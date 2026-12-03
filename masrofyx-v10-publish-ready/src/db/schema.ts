import { relations } from "drizzle-orm";
import {
  doublePrecision,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  uid: text("uid").notNull().unique(),
  email: text("email").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

export const expenses = pgTable("expenses", {
  id: text("id").primaryKey(),
  userId: integer("user_id")
    .references(() => users.id)
    .notNull(),
  date: text("date").notNull(),
  category: text("category").notNull(),
  amount: doublePrecision("amount").notNull(),
  note: text("note").notNull().default(""),
  createdAt: timestamp("created_at").defaultNow(),
});

export const financialProfiles = pgTable("financial_profiles", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .references(() => users.id)
    .notNull()
    .unique(),
  income: doublePrecision("income").notNull().default(0),
  monthlyEssentials: doublePrecision("monthly_essentials").notNull().default(0),
  debts: doublePrecision("debts").notNull().default(0),
  debtPayment: doublePrecision("debt_payment").notNull().default(0),
  debtMonths: integer("debt_months").notNull().default(0),
  debtInstallmentsRemaining: integer("debt_installments_remaining").notNull().default(0),
  savings: doublePrecision("savings").notNull().default(0),
  goal: text("goal").notNull().default(""),
  goalAmount: doublePrecision("goal_amount").notNull().default(0),
  goalMonths: integer("goal_months").notNull().default(0),
  spendingHabits: text("spending_habits").notNull().default("[]"),
  savingOpportunity: text("saving_opportunity").notNull().default(""),
  coachAnalysis: text("coach_analysis").notNull().default(""),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const usersRelations = relations(users, ({ many, one }) => ({
  expenses: many(expenses),
  profile: one(financialProfiles, {
    fields: [users.id],
    references: [financialProfiles.userId],
  }),
}));

export const expensesRelations = relations(expenses, ({ one }) => ({
  user: one(users, {
    fields: [expenses.userId],
    references: [users.id],
  }),
}));

export const financialProfilesRelations = relations(financialProfiles, ({ one }) => ({
  user: one(users, {
    fields: [financialProfiles.userId],
    references: [users.id],
  }),
}));
