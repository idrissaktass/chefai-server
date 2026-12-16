import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import path from "path";
import { connectDB } from "./config/db.js";

import { recipeRoute } from "./routes/recipe.js";
import { authRoute } from "./routes/auth.js";
import { savedRecipeRoute } from "./routes/savedRecipes.js";
import { weeklyPlanRoute } from "./routes/weeklyPlan.js";
import { shoppingListRoute } from "./routes/shopping-list.js";
import { premiumRoutes } from "./routes/premium.js";
import { mealRoute } from "./routes/meals.js";
import { openaiRoute } from "./routes/openai.js";
import { dailySuggestionRoute } from "./routes/dailySuggestion.js";
import { partnerRoute } from "./routes/partner.js";
import { recipeOfTheDayRoute } from "./routes/recipeOfTheDay.js";

dotenv.config();
connectDB();

const app = express();
app.use(cors());

// Günlük plan öğün görselleri (utils/mealImageCatalog.js). Log middleware'inden önce: her görsel isteği log'a düşmesin.
// Dosya adları sabit ve içerik değişmez → uzun önbellek
app.use(
  "/meal-images",
  express.static(path.join(process.cwd(), "public", "meal-images"), { maxAge: "30d", immutable: true })
);

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// 🔥 Global request logging
app.use((req, res, next) => {
  console.error(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  if (req.body && Object.keys(req.body).length > 0) {
    console.error("[BODY]", JSON.stringify(req.body).substring(0, 200));
  }
  next();
});

app.use((req, res, next) => {
  if (req.url.includes("update-recipe-image")) {
    console.error("📩 Incoming:", req.method, req.url, req.body);
  }
  next();
});

app.use("/api/auth", authRoute);
app.use("/api", recipeRoute);
app.use("/api", savedRecipeRoute);
app.use("/api", weeklyPlanRoute);
app.use("/api", shoppingListRoute);
app.use("/api/premium", premiumRoutes);
app.use("/api", mealRoute);
app.use("/api/openai", openaiRoute);
app.use("/api", dailySuggestionRoute);
app.use("/api/partner", partnerRoute);
app.use("/api", recipeOfTheDayRoute);

// Body-parser JSON syntax error handler
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON body" });
  }
  next(err);
});

const port = process.env.PORT || 8080;
app.listen(port, () => console.log("Server running on port", port));

export default app;
