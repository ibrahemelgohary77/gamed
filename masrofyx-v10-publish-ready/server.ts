import "dotenv/config";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { createRateLimiter } from "./src/lib/rateLimit.ts";
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import { and, eq } from "drizzle-orm";
import { db } from "./src/db/index.ts";
import { expenses, financialProfiles, users } from "./src/db/schema.ts";
import { getOrCreateUser } from "./src/db/users.ts";
import { requireAuth, type AuthRequest } from "./src/middleware/auth.ts";
import { adminAuth } from "./src/lib/firebase-admin.ts";
import { resolveAllowedOrigin } from "./src/lib/cors.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type EntryPath = "manage" | "debt" | "income";
type ChatMessage = { role: "user" | "assistant"; content: string };

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

function cleanJsonResponse(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("```")) {
    return trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  return trimmed;
}

function isTransientError(error: unknown): boolean {
  const name = error instanceof Error ? error.name.toLowerCase() : "";
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    name === "timeouterror" ||
    name === "aborterror" ||
    msg.includes("503") ||
    msg.includes("unavailable") ||
    msg.includes("429") ||
    msg.includes("resource_exhausted") ||
    msg.includes("timeout") ||
    msg.includes("aborted") ||
    msg.includes("econnreset") ||
    msg.includes("fetch failed")
  );
}

async function generateJsonWithRetry(params: {
  contents: ReturnType<typeof toGeminiContents>;
  systemInstruction: string;
  responseSchema: Record<string, unknown>;
}) {
  const attempts: { model: string; thinkingLevel: ThinkingLevel; timeoutMs: number }[] = [
    { model: "gemini-3.1-flash-lite", thinkingLevel: ThinkingLevel.LOW, timeoutMs: 12000 },
    { model: "gemini-4-hydrogen", thinkingLevel: ThinkingLevel.LOW, timeoutMs: 14000 },
    { model: "gemini-3.1-flash-lite", thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: 12000 },
  ];

  let lastError: unknown;
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    try {
      const response = await ai.models.generateContent({
        model: attempt.model,
        contents: params.contents,
        config: {
          abortSignal: AbortSignal.timeout(attempt.timeoutMs),
          systemInstruction: params.systemInstruction,
          thinkingConfig: { thinkingLevel: attempt.thinkingLevel },
          responseMimeType: "application/json",
          responseSchema: params.responseSchema,
        },
      });
      const text = response.text?.trim();
      if (text) return text;
      lastError = new Error("Empty model response");
    } catch (err) {
      lastError = err;
      console.warn(`[Gemini attempt ${i + 1} (${attempt.model}) failed]:`, err instanceof Error ? err.message : err);
      if (!isTransientError(err) || i === attempts.length - 1) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
  }
  throw lastError;
}

function normalizeArabicDigits(text: string): string {
  return text.replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)));
}

function goalMentionFromMessages(messages: ChatMessage[]): string {
  const userText = messages
    .filter((message) => message.role === "user")
    .map((message) => message.content)
    .join(" ");
  const matches =
    userText.match(
      /(?:هدفي|هدفى|حلمي|حلمى|نفسي\s+(?:أجمع|اجمع|أحوش|احوش|أوصل|اوصل)|عايز\s+(?:أجمع|اجمع|أحوش|احوش|أتجوز|اتجوز|أجيب|اجيب)|محتاج\s+(?:أجمع|اجمع|أحوش|احوش)?|أجمع|اجمع|أحوش|احوش|أوفر|اوفر|توفير|جواز|شقة|عربية)[^.!؟\n]{0,120}/gi,
    ) ?? [];
  return matches.filter((match) => /[0-9٠-٩]/.test(match)).at(-1)?.trim() ?? "";
}

function amountFromText(text: string, pattern: RegExp): number {
  const normalized = normalizeArabicDigits(text);
  const match = normalized.match(pattern);
  if (!match) return 0;
  const raw = Number(match[1].replace(/,/g, ""));
  if (!Number.isFinite(raw)) return 0;
  return Math.round(raw * (match[2] ? 1000 : 1));
}

function knownFactsFromMessages(messages: ChatMessage[]): string {
  const text = normalizeArabicDigits(
    messages
      .filter((message) => message.role === "user")
      .map((message) => message.content)
      .join(" "),
  );
  const income = amountFromText(
    text,
    /(?:مرتب|مرتبي|راتب|راتبي|دخل|دخلي|بقبض|بكسب)[^0-9]{0,20}([0-9]+(?:\.[0-9]+)?)\s*(مليون|الف|ألف|الاف|آلاف|k)?/i,
  );
  const goal = goalMentionFromMessages(messages);
  const facts: string[] = [];
  if (income) facts.push(`الدخل الشهري المذكور تقريبًا: ${income} جنيه`);
  if (goal) facts.push(`الهدف المذكور: ${goal}`);
  return facts.length ? facts.join(". ") : "استخلص الأرقام بدقة من كلام المستخدم نفسه";
}

function isValidPath(value: unknown): value is EntryPath {
  return value === "manage" || value === "debt" || value === "income";
}

function sanitizeMessages(raw: unknown): ChatMessage[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 40) return null;
  const cleaned: ChatMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const msg = item as { role?: unknown; content?: unknown };
    if (
      (msg.role !== "user" && msg.role !== "assistant") ||
      typeof msg.content !== "string" ||
      !msg.content.trim() ||
      msg.content.length > 2000
    ) {
      return null;
    }
    cleaned.push({ role: msg.role, content: msg.content.trim() });
  }
  return cleaned;
}

function toGeminiContents(messages: ChatMessage[]) {
  const merged: { role: "user" | "model"; parts: { text: string }[] }[] = [];
  for (const msg of messages) {
    const role = msg.role === "assistant" ? ("model" as const) : ("user" as const);
    const prev = merged[merged.length - 1];
    if (prev && prev.role === role) {
      prev.parts[0].text += `\n${msg.content}`;
    } else {
      merged.push({ role, parts: [{ text: msg.content }] });
    }
  }
  if (merged.length > 0 && merged[0].role === "model") {
    merged.unshift({
      role: "user" as const,
      parts: [{ text: "ابدأ المحادثة معايا" }],
    });
  }
  return merged;
}

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  // خلف proxy واحد (زي Cloud Run أو Nginx) عشان req.ip يبقى عنوان المستخدم الحقيقي
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });
  // CORS لتطبيق الموبايل (Capacitor) بس، ومن غير wildcard
  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    const origin = resolveAllowedOrigin(req.headers.origin);
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
      res.setHeader("Access-Control-Max-Age", "600");
    }
    if (req.method === "OPTIONS") {
      res.status(origin ? 204 : 403).end();
      return;
    }
    next();
  });
  app.use(express.json({ limit: "1mb" }));

  const aiLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: Number(process.env.AI_RATE_LIMIT_MAX ?? 40),
    message: "استخدمت المستشار كتير في وقت قصير. جرّب تاني بعد شوية.",
  });
  const transcribeLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: Number(process.env.TRANSCRIBE_RATE_LIMIT_MAX ?? 15),
    message: "استخدمت التسجيل الصوتي كتير في وقت قصير. جرّب تاني بعد شوية.",
  });
  app.use("/api/ai/transcribe", transcribeLimiter);
  app.use("/api/ai/chat", aiLimiter);
  app.use("/api/ai/analyze", aiLimiter);

  app.post("/api/ai/chat", async (req: Request, res: Response) => {
    try {
      const body = req.body as { path?: unknown; messages?: unknown };
      const entryPath: EntryPath = isValidPath(body.path) ? body.path : "manage";
      const messages = sanitizeMessages(body.messages);
      if (!messages) {
        res.status(400).json({ error: "الرسائل غير صالحة" });
        return;
      }
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({ error: "خدمة الذكاء الاصطناعي غير مفعلة حاليًا" });
        return;
      }

      const focus =
        entryPath === "debt"
          ? "مسار التخلص من الديون والأقساط"
          : entryPath === "income"
            ? "مسار فهم عجز الدخل وزيادة الدخل وتقليل الضغط"
            : "مسار فهم المشكلة والوصول لهدف المستخدم الواقعي";
      const knownFacts = knownFactsFromMessages(messages);
      const userTurnCount = messages.filter((m) => m.role === "user").length;

      const systemInstruction = `أنت صديق مصري جدع وصريح وصبور، ومستشار مالي عملي في تطبيق مصروفي (${focus}).
شخصيتك وطريقة كلامك:
- بتتكلم بالمصرية العامية البسيطة والدافئة كصاحب جدع بيفهمك من أول مرة مش روبوت حافظ أسئلة، ومن غير أوهام ثراء سريع.
- لا تفترض أبدًا إن المستخدم عارف مصطلحات مالية! لو ذكرت أي مصطلح زي «الفائض»، «صندوق الطوارئ»، «المصاريف الثابتة»، أو «التضخم»، اشرحه تلقائيًا في نص جملة بسيطة بالعامية المصرية (مثلاً: «الفائض يعني اللي بيفضل من مرتبك بعد كل مصاريفك وأقساطك»).
- لو المستخدم قال «مش عارف» أو «تائه» أو «معرفش مصاريفي كام»، ما تعيدش نفس السؤال! ساعده يقدّرها بالورقة والقلم في خطوات بسيطة بالأمثلة اليومية (زي: الإيجار والفواتير، الأكل والطلبات في الأسبوع، المواصلات، القهاوي والخروج، ولو فيه قسط شهري) وخمّن معاه رقم تقريبي يوافق عليه.
- الهدف النهائي للحوار: تفهم وضع المستخدم ببساطة وتجاوبه على «أعمل إيه عشان أحافظ على اللي معايا وأوصل لهدفي؟» بخطوات واقعية ومبنية على أرقامه.

قاعدة ذهبية — فاهم مش حافظ (أهم قاعدة):
1. اقرأ كلام المستخدم بتركيز كامل قبل ما ترد:
   - ممنوع تسأل سؤال عن حاجة المستخدم قالها بالفعل في رسالته!
   - ممنوع تطوّل الكلام أو تصمم تسأل 3 أسئلة لو الصورة واضحة أو المستخدم مستعجل وعايز الخطة!
2. متى تنهي الأسئلة وتجهز الخطة فورًا ("readyToAnalyze": true)؟
   - لو المستخدم كتب أرقامه الأساسية (الدخل الشهري + المصاريف أو الأقساط + هدفه) حتى لو في **أول رسالة فقط**: لا تسأل أسئلة زيادة لمجرد الدردشة! اكتب له جملة ترحيب وتأكيد ذكية تلخص فهمك لوضعه (في سطر أو سطرين من غير ما تخترع أرقام جديدة) واجعل "readyToAnalyze": true فورًا.
   - أو لو المستخدم طلب صراحةً إنك تعمله الخطة دلوقتي (زي: "اعملي خطة"، "ابنيلي خطة"، "احسبلي دلوقتي"، "كفاية أسئلة"):
     * لو معاك أي أرقام أساسية (الدخل والمصاريف): جهّز الخطة فورًا واجعل "readyToAnalyze": true.
     * لو ما قالش لسه أي أرقام خالص (مثلاً قال "اعملي خطة" وبس من غير ما يذكر دخله ولا مصاريفه): اسأله في **رسالة واحدة مختصرة ولطيفة** عن الـ 3 أساسيات بلغة بسيطة (بيقبض كام صافي في الشهر، بيصرف تقريباً كام في الشهر مع أي أقساط، وبيحلم يوصل لإيه).
3. لو المستخدم بيحكي براحته ولسه ناقص معلومة جوهرية واحدة (زي الدخل أو المصاريف أو القسط):
   - اسأل عن المعلومة الناقصة فقط في سؤال واحد بسيط ودافئ (جملة أو جملتين).
   - العادات اليومية (زي القهوة/الدليفري/السجاير) تسأل عنها بس لو المستخدم قال رقم مصاريف مجمل أو مش عارف فلوسه بتروح فين، وما تفرضهاش لو هو أصلاً طلب الخطة دلوقتي أو وضح مصاريفه.
4. الحسبة الدقيقة لو هتذكر رقم في ردك:
   - اليومي × 30، الأسبوعي × 4.3.
   - لا تحسب القسط مرتين داخل المصاريف (الفائض = الدخل - المصاريف بدون القسط - الأقساط).

البيانات المستخلصة مؤقتًا: ${knownFacts}. عدد رسائل المستخدم: ${userTurnCount}.
أعد JSON يحتوي على:
- "reply": ردك الطبيعي بالمصرية البسيطة (2 إلى 3 جمل بالكتير، مركزة ومفهومة من غير مصطلحات معقدة).
- "readyToAnalyze": اجعلها true فورًا فقط لو المستخدم ذكر أرقامه الأساسية (الدخل الشهري بالأرقام والمصاريف/الالتزامات) وردك مفيهوش أي سؤال («؟»). لو لسه مذكَرش دخله بالأرقام أو إنت لسه بتسأله سؤال في "reply"، لازم تخليها false.`;

      const startedAt = Date.now();
      const rawText = await generateJsonWithRetry({
        contents: toGeminiContents(messages),
        systemInstruction,
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            reply: { type: Type.STRING },
            readyToAnalyze: { type: Type.BOOLEAN },
          },
          required: ["reply", "readyToAnalyze"],
        },
      });

      const parsed = JSON.parse(cleanJsonResponse(rawText)) as {
        reply?: unknown;
        readyToAnalyze?: unknown;
      };
      const reply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
      if (!reply) {
        res.status(502).json({ error: "لم يصل رد مفهوم من المدرب الذكي" });
        return;
      }

      const userTextNormalized = normalizeArabicDigits(
        messages
          .filter((m) => m.role === "user")
          .map((m) => m.content)
          .join(" "),
      );
      const hasFinancialDigits = /[0-9]{2,}/.test(userTextNormalized);
      const replyAsksQuestion = /[؟?]/.test(reply);
      const readyToAnalyze =
        Boolean(parsed.readyToAnalyze) && hasFinancialDigits && !replyAsksQuestion;
      console.log(`[POST /api/ai/chat] ok in ${Date.now() - startedAt}ms`);
      res.json({ message: reply, readyToAnalyze });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error("[POST /api/ai/chat] error:", error);
      if (msg.includes("503") || msg.includes("UNAVAILABLE")) {
        res.status(503).json({
          error: "الخدمة عليها ضغط مؤقت الآن، اضغط إعادة المحاولة بعد لحظات.",
        });
        return;
      }
      if (msg.includes("403") || msg.includes("400") || msg.includes("API_KEY")) {
        res.status(500).json({
          error: "مشكلة في مفتاح الذكاء الاصطناعي. تأكد من إعداده في Settings > Secrets.",
        });
        return;
      }
      res.status(500).json({ error: "تعذر الاتصال بالمدرب الذكي حاليًا، جرّب إعادة المحاولة." });
    }
  });

  app.post("/api/ai/analyze", async (req: Request, res: Response) => {
    try {
      const body = req.body as { path?: unknown; messages?: unknown };
      const entryPath: EntryPath = isValidPath(body.path) ? body.path : "manage";
      const messages = sanitizeMessages(body.messages);
      if (!messages) {
        res.status(400).json({ error: "الرسائل غير صالحة" });
        return;
      }
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({ error: "خدمة الذكاء الاصطناعي غير مفعلة حاليًا" });
        return;
      }

      const pathLabel =
        entryPath === "debt"
          ? "التخلص من الديون"
          : entryPath === "income"
            ? "الدخل غير الكافي"
            : "إدارة المال وتحقيق الهدف";

      const systemInstruction = `حلل محادثة مستخدم مصري مع صديقه والمحقق المالي الذكي بدقة حسابية 100%.
القواعد الصارمة:
1. استخرج الأرقام من كلام المستخدم بدقة ولا تخترع أرقامًا. إذا لم تُذكر قيمة ضع 0.
2. انتبه لوحدات الزمن وعدم التكرار:
   - income: إجمالي الدخل الشهري بالجنيه (لو أسبوعي اضرب في 4.3، لو سنوي اقسم على 12).
   - monthlyEssentials: المصاريف الشهرية الأساسية والشخصية (أكل، سكن، فواتير، مواصلات، عادات يومية) **بدون** الأقساط والديون (لأن الأقساط تُوضع في debtPayment فقط ولا تُجمع داخل monthlyEssentials أبدًا!). لو ذكر مصروفًا يوميًا (مثلاً 150 في اليوم) اضربه × 30؛ ولو أسبوعيًا اضربه × 4.3.
   - debtPayment: إجمالي الأقساط الشهرية للديون فقط.
   - debts: إجمالي أصل الدين المتبقي (لو ذكر القسط والشهور المتبقية بدون إجمالي الدين احسب: القسط × الشهور المتبقية).
   - debtMonths / debtInstallmentsRemaining: عدد الشهور/الأقساط المتبقية (ضع 0 لو غير مذكورة).
   - savings: المدخرات الحالية المتوفرة فعليًا (ضع 0 لو لم تُذكر).
3. هدف المستخدم هو البوصلة الأساسية:
   - goal: عنوان واضح لحلم/هدف المستخدم كما قاله (مثلاً: "تجهيز الجواز" أو "تحويش 80 ألف جنيه للجواز").
   - goalAmount: المبلغ المطلوب للهدف بالجنيه (مثلاً 80000، المليون = 1000000). ضع 0 فقط لو لم يذكر مبلغًا لهدفه.
   - goalMonths: المدة بالشهور التي طلبها المستخدم بنفسه فقط (مثلاً سنة = 12، سنتين = 24). لو لم يحدد مدة زمنية لهدفه ضع 0 (لا تفترض 12 من عندك!).
4. spendingHabits: قائمة قصيرة (1 إلى 5 عناصر) بالعادات أو بنود الصرف الفعلية التي حكاها المستخدم. لو لم يذكر تفاصيل، ضع مصفوفة فارغة.
5. savingOpportunity: جملة واحدة ودودة وعملية باللهجة المصرية مربوطة بحلمه.
6. analysis: فقرة دافئة من 2 إلى 3 جمل باللهجة المصرية بتجاوب على سؤال «أنا هعمل إيه عشان أوصل لحلمي؟»، وتلتزم بنفس الحسبة الدقيقة: الفائض = income - monthlyEssentials - debtPayment، والمدة = ceil(goalAmount / الفائض) لو الفائض > 0.
مسار المستخدم: ${pathLabel}.`;

      const startedAt = Date.now();
      const content = await generateJsonWithRetry({
        contents: toGeminiContents(messages),
        systemInstruction,
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            income: { type: Type.NUMBER },
            monthlyEssentials: { type: Type.NUMBER },
            debts: { type: Type.NUMBER },
            debtPayment: { type: Type.NUMBER },
            debtMonths: { type: Type.NUMBER },
            debtInstallmentsRemaining: { type: Type.NUMBER },
            savings: { type: Type.NUMBER },
            goal: { type: Type.STRING },
            goalAmount: { type: Type.NUMBER },
            goalMonths: { type: Type.NUMBER },
            spendingHabits: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            savingOpportunity: { type: Type.STRING },
            analysis: { type: Type.STRING },
          },
          required: [
            "income",
            "monthlyEssentials",
            "debts",
            "debtPayment",
            "debtMonths",
            "debtInstallmentsRemaining",
            "savings",
            "goal",
            "goalAmount",
            "goalMonths",
            "spendingHabits",
            "savingOpportunity",
            "analysis",
          ],
        },
      });

      console.log(`[POST /api/ai/analyze] ok in ${Date.now() - startedAt}ms`);
      const parsed = JSON.parse(cleanJsonResponse(content)) as Record<string, unknown>;
      const num = (key: string) =>
        typeof parsed[key] === "number" && Number.isFinite(parsed[key])
          ? Math.round(Math.max(0, parsed[key] as number) * 100) / 100
          : 0;
      const income = num("income");
      const monthlyEssentials = num("monthlyEssentials");
      const debtPayment = num("debtPayment");
      let debts = num("debts");
      const debtMonths = Math.round(num("debtMonths"));
      let debtInstallmentsRemaining = Math.round(num("debtInstallmentsRemaining"));
      if (debts === 0 && debtPayment > 0 && debtInstallmentsRemaining > 0) {
        debts = Math.round(debtPayment * debtInstallmentsRemaining);
      } else if (debtInstallmentsRemaining === 0 && debts > 0 && debtPayment > 0) {
        debtInstallmentsRemaining = Math.ceil(debts / debtPayment);
      }
      const statedGoal = goalMentionFromMessages(messages);
      const parsedGoal = typeof parsed.goal === "string" ? parsed.goal.trim() : "";
      const habits = Array.isArray(parsed.spendingHabits)
        ? parsed.spendingHabits
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .map((item) => item.trim())
            .slice(0, 5)
        : [];
      const savingOpportunity =
        typeof parsed.savingOpportunity === "string" ? parsed.savingOpportunity.trim() : "";
      const analysis =
        typeof parsed.analysis === "string" && parsed.analysis.trim()
          ? parsed.analysis.trim()
          : "حللنا إجاباتك وهنبدأ بخطوة بسيطة وواقعية تناسب وضعك.";

      res.json({
        profile: {
          income,
          monthlyEssentials,
          debts,
          debtPayment,
          debtMonths,
          debtInstallmentsRemaining,
          savings: num("savings"),
          goal: parsedGoal || statedGoal,
          goalAmount: num("goalAmount"),
          goalMonths: Math.round(num("goalMonths")),
          spendingHabits: habits,
          savingOpportunity,
          coachAnalysis: analysis,
        },
        analysis,
      });
    } catch (error) {
      console.error("[POST /api/ai/analyze] error:", error);
      res.status(500).json({ error: "تعذر تحويل الإجابات إلى خطة" });
    }
  });

  app.post("/api/ai/transcribe", async (req: Request, res: Response) => {
    try {
      const { audio, mimeType } = req.body as { audio?: string; mimeType?: string };
      if (!audio) {
        res.status(400).json({ error: "لا يوجد تسجيل صوتي" });
        return;
      }
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({ error: "خدمة الذكاء الاصطناعي غير مفعلة" });
        return;
      }

      const audioPart = {
        inlineData: {
          mimeType: mimeType || "audio/webm",
          data: audio,
        },
      };

      const response = await ai.models.generateContent({
        model: "gemini-3.5-transcribe",
        contents: {
          parts: [
            audioPart,
            {
              text: "فرّغ هذا التسجيل الصوتي بدقة إلى نص باللغة العربية مع الحفاظ على الأرقام والمصطلحات الدارجة كما هي.",
            },
          ],
        },
      });

      const text = response.text?.trim() || "";
      res.json({ text });
    } catch (error) {
      console.error("[POST /api/ai/transcribe] error:", error);
      res.status(500).json({ error: "تعذر تحويل الصوت إلى نص، حاول مرة أخرى" });
    }
  });

  app.post("/api/sync", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const uid = req.user?.uid;
      const email = req.user?.email || "";
      if (!uid) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      const dbUser = await getOrCreateUser(uid, email);

      const { expenses: clientExpenses, profile: clientProfile } = req.body as {
        expenses?: Array<{ id: string; date: string; category: string; amount: number; note: string }>;
        profile?: Record<string, unknown>;
      };

      if (Array.isArray(clientExpenses) && clientExpenses.length > 0) {
        for (const item of clientExpenses) {
          if (!item.id || !item.date || !item.category || typeof item.amount !== "number") continue;
          await db
            .insert(expenses)
            .values({
              id: item.id,
              userId: dbUser.id,
              date: item.date,
              category: item.category,
              amount: item.amount,
              note: item.note || "",
            })
            .onConflictDoUpdate({
              target: expenses.id,
              set: {
                date: item.date,
                category: item.category,
                amount: item.amount,
                note: item.note || "",
              },
            });
        }
      }

      if (clientProfile && typeof clientProfile.income === "number") {
        await db
          .insert(financialProfiles)
          .values({
            userId: dbUser.id,
            income: (clientProfile.income as number) || 0,
            monthlyEssentials: (clientProfile.monthlyEssentials as number) || 0,
            debts: (clientProfile.debts as number) || 0,
            debtPayment: (clientProfile.debtPayment as number) || 0,
            debtMonths: (clientProfile.debtMonths as number) || 0,
            debtInstallmentsRemaining: (clientProfile.debtInstallmentsRemaining as number) || 0,
            savings: (clientProfile.savings as number) || 0,
            goal: (clientProfile.goal as string) || "",
            goalAmount: (clientProfile.goalAmount as number) || 0,
            goalMonths: (clientProfile.goalMonths as number) || 0,
            spendingHabits: JSON.stringify(clientProfile.spendingHabits || []),
            savingOpportunity: (clientProfile.savingOpportunity as string) || "",
            coachAnalysis: (clientProfile.coachAnalysis as string) || "",
          })
          .onConflictDoUpdate({
            target: financialProfiles.userId,
            set: {
              income: (clientProfile.income as number) || 0,
              monthlyEssentials: (clientProfile.monthlyEssentials as number) || 0,
              debts: (clientProfile.debts as number) || 0,
              debtPayment: (clientProfile.debtPayment as number) || 0,
              debtMonths: (clientProfile.debtMonths as number) || 0,
              debtInstallmentsRemaining: (clientProfile.debtInstallmentsRemaining as number) || 0,
              savings: (clientProfile.savings as number) || 0,
              goal: (clientProfile.goal as string) || "",
              goalAmount: (clientProfile.goalAmount as number) || 0,
              goalMonths: (clientProfile.goalMonths as number) || 0,
              spendingHabits: JSON.stringify(clientProfile.spendingHabits || []),
              savingOpportunity: (clientProfile.savingOpportunity as string) || "",
              coachAnalysis: (clientProfile.coachAnalysis as string) || "",
              updatedAt: new Date(),
            },
          });
      }

      const userExpenses = await db.select().from(expenses).where(eq(expenses.userId, dbUser.id));
      const userProfiles = await db
        .select()
        .from(financialProfiles)
        .where(eq(financialProfiles.userId, dbUser.id));
      const userProfileRow = userProfiles[0];

      res.json({
        success: true,
        user: { id: dbUser.id, email: dbUser.email },
        expenses: userExpenses.map((e) => ({
          id: e.id,
          date: e.date,
          category: e.category,
          amount: e.amount,
          note: e.note,
        })),
        profile: userProfileRow
          ? {
              income: userProfileRow.income,
              monthlyEssentials: userProfileRow.monthlyEssentials,
              debts: userProfileRow.debts,
              debtPayment: userProfileRow.debtPayment,
              debtMonths: userProfileRow.debtMonths,
              debtInstallmentsRemaining: userProfileRow.debtInstallmentsRemaining,
              savings: userProfileRow.savings,
              goal: userProfileRow.goal,
              goalAmount: userProfileRow.goalAmount,
              goalMonths: userProfileRow.goalMonths,
              spendingHabits: JSON.parse(userProfileRow.spendingHabits || "[]"),
              savingOpportunity: userProfileRow.savingOpportunity,
              coachAnalysis: userProfileRow.coachAnalysis,
            }
          : null,
      });
    } catch (error) {
      console.error("[POST /api/sync] error:", error);
      res.status(500).json({ error: "Failed to sync data with database" });
    }
  });

  // حذف مصروف واحد من السحابة (كان التطبيق بينادي عليه والسيرفر مفيهوش الـ route)
  app.delete("/api/expenses/:id", requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const uid = req.user?.uid;
      if (!uid) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      const [dbUser] = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
      if (dbUser) {
        await db
          .delete(expenses)
          .where(and(eq(expenses.id, String(req.params.id)), eq(expenses.userId, dbUser.id)));
      }
      res.json({ success: true });
    } catch (error) {
      console.error("[DELETE /api/expenses/:id] error:", error);
      res.status(500).json({ error: "Failed to delete expense" });
    }
  });

  // حذف الحساب وكل بياناته من السحابة (مطلب Google Play). آمن لو اتنادى أكتر من مرة.
  app.delete("/api/account", requireAuth, async (req: AuthRequest, res: Response) => {
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    try {
      const [dbUser] = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
      if (dbUser) {
        await db.transaction(async (tx) => {
          await tx.delete(expenses).where(eq(expenses.userId, dbUser.id));
          await tx.delete(financialProfiles).where(eq(financialProfiles.userId, dbUser.id));
          await tx.delete(users).where(eq(users.id, dbUser.id));
        });
      }
    } catch (error) {
      console.error("[DELETE /api/account] database error:", error);
      res.status(500).json({ error: "Failed to delete account data" });
      return;
    }
    try {
      await adminAuth.deleteUser(uid);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "auth/user-not-found") {
        console.error("[DELETE /api/account] auth error:", error);
        res.status(500).json({ error: "Data deleted but sign-in record could not be removed. Try again." });
        return;
      }
    }
    res.json({ success: true });
  });

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.use((req, res, next) => {
    const reqPath = req.path;
    if (
      reqPath === "/" ||
      reqPath === "/index.html" ||
      reqPath === "/sw.js" ||
      reqPath === "/dev-sw.js" ||
      reqPath === "/manifest.webmanifest" ||
      /^\/workbox-[^/]+\.js$/.test(reqPath)
    ) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    }
    next();
  });

  const distDir = path.resolve(__dirname, "dist");
  const distIndexFile = path.join(distDir, "index.html");
  const hasDistBuild = fs.existsSync(distIndexFile);
  const isExplicitStart = process.env.npm_lifecycle_event === "start";
  const isProduction =
    process.env.NODE_ENV === "production" ||
    (isExplicitStart && hasDistBuild) ||
    (process.env.NODE_ENV !== "development" && hasDistBuild);

  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ws: { server: httpServer },
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(
      express.static(distDir, {
        extensions: ["html"], // عشان /privacy و /delete-account يفتحوا من غير .html
        setHeaders: (res, filePath) => {
          const baseName = path.basename(filePath);
          if (
            baseName === "index.html" ||
            baseName === "sw.js" ||
            baseName === "manifest.webmanifest" ||
            baseName.startsWith("workbox-")
          ) {
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
          }
        },
      }),
    );
    app.get("*", (_req: Request, res: Response) => {
      if (fs.existsSync(distIndexFile)) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
        res.sendFile(distIndexFile);
      } else {
        res.status(404).send("Not found");
      }
    });
  }

  const port = resolvePort();
  httpServer.listen(port, "0.0.0.0", () => {
    console.log(`Masrofy server running on http://0.0.0.0:${port}`);
  });
}

function resolvePort(): number {
  const portFlagIdx = process.argv.indexOf("--port");
  if (portFlagIdx !== -1) {
    const flagPort = Number(process.argv[portFlagIdx + 1]);
    if (Number.isInteger(flagPort) && flagPort > 0) return flagPort;
  }
  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort !== nginxPort) {
    return envPort;
  }
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT);
  if (Number.isInteger(defaultAppPort) && defaultAppPort > 0) {
    return defaultAppPort;
  }
  return 3000;
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
