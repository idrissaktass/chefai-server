import { Router } from "express";
import OpenAI from "openai";
import jwt from "jsonwebtoken";
import { User } from "../models/User.js";
import { Meal } from "../models/Meal.js";
import { DailySuggestion } from "../models/DailySuggestion.js";
import { searchFoodImage } from "./recipe.js";

const router = Router();

const JWT_SECRET = process.env.JWT_SECRET ||
  "d5f721491a7b51a3c83511efd6457e87729f100ee8f2c3191e4f4384c45f373a2f880ac2fef1fb574d43a4f80e9f4181010b925059da21a0a994e895c01ba0eb";

const authMiddleware = (req, res, next) => {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: "Token yok" });
  try {
    const decoded = jwt.verify(header.split(" ")[1], JWT_SECRET);
    req.userId = decoded.id;
    next();
  } catch {
    return res.status(401).json({ error: "Geçersiz token" });
  }
};

// ── TDEE hesaplama ──────────────────────────────────────────────────────────
const ACTIVITY = {
  sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, "very-active": 1.9,
};

function calcTDEE(user) {
  const { age, weight, height, gender, goal, activityLevel = "moderate" } = user;
  if (!age || !weight || !height || !gender) return 2000;

  const bmr = gender === "male"
    ? 10 * weight + 6.25 * height - 5 * age + 5
    : 10 * weight + 6.25 * height - 5 * age - 161;

  let tdee = bmr * (ACTIVITY[activityLevel] || 1.55);
  if (goal === "lose") tdee -= 500;
  if (goal === "gain") tdee += 300;
  if (goal === "muscle_gain") tdee += 400;
  return Math.round(tdee);
}

// ── Öğün görselleri (Pixabay stok fotoğraf) ────────────────────────────────
const IMAGE_QUERY_RULE =
  '- imageQuery: 1-3 word English name of the MAIN dish, as you would type it into a stock photo site ' +
  '(e.g. "avocado toast", "chicken salad", "oatmeal", "salmon"). No amounts, no adjectives like "healthy", no side items.';

// imageQuery yoksa (eski kayıtlar) İngilizce isimden sade bir arama terimi çıkar:
// "Grilled Chicken (150g) with Rice + Salad" → "Grilled Chicken"
function fallbackImageQuery(nameEn = "") {
  return nameEn
    .replace(/\(.*?\)/g, " ")
    .split(/\+|,|&| with | and /i)[0]
    .replace(/[^a-zA-Z\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 3)
    .join(" ");
}

// Öğün için görsel arar. Bulamazsa "" döner (tekrar aranmasın diye), hata fırlatmaz.
async function findMealImage(meal) {
  const query = (meal?.imageQuery || "").trim() || fallbackImageQuery(meal?.name_en);
  if (!query) return "";

  const words = query.split(/\s+/);
  // Çok kelimeli aramada sonuç yoksa ilk kelimeyi atıp bir kez daha dene: "spicy lentil soup" → "lentil soup"
  const attempts = words.length > 1 ? [query, words.slice(1).join(" ")] : [query];

  for (const q of attempts) {
    try {
      const url = await searchFoodImage(q);
      if (url) return url;
    } catch (err) {
      console.log("Meal image search failed:", q, err.message);
      return "";
    }
  }
  return "";
}

// Verilen öğünlerden görseli olmayanlara paralel olarak görsel ekler (nesneleri yerinde değiştirir).
// Döndürdüğü liste, görseli yeni eklenen öğün tiplerini verir.
async function attachMealImages(meals, types = MEAL_TYPES) {
  const changed = [];
  await Promise.all(
    types.map(async (type) => {
      const meal = meals?.[type];
      if (!meal?.name_en || meal.imageUrl !== undefined) return;
      meal.imageUrl = await findMealImage(meal);
      changed.push(type);
    })
  );
  return changed;
}

// ── AI ile 4 öğün üret ─────────────────────────────────────────────────────
async function generateMeals({ targetCal, language = "en", excludeNames = [], dietMode = "normal" }) {
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

  const excludeClause = excludeNames.length
    ? `AVOID these meals (already suggested today): ${excludeNames.join(", ")}.`
    : "";

  const dietClauses = {
    vegan: "All meals must be 100% vegan (no meat, fish, dairy, eggs, or honey).",
    vegetarian: "All meals must be vegetarian (no meat or fish, but dairy and eggs are allowed).",
    keto: "All meals must be ketogenic: very low carb (under 30g total), high fat, moderate protein.",
    normal: "",
  };
  const dietClause = dietClauses[dietMode] || "";

  const bkfCal   = Math.round(targetCal * 0.25);
  const lunchCal  = Math.round(targetCal * 0.35);
  const snackCal  = Math.round(targetCal * 0.10);
  const dinnerCal = Math.round(targetCal * 0.30);

  const prompt = `
You are a registered dietitian creating a realistic one-day meal plan.

Daily calorie target: ${targetCal} kcal.
${dietClause}
${excludeClause}

Suggest 4 meals: breakfast (~${bkfCal} kcal), lunch (~${lunchCal} kcal), snack (~${snackCal} kcal), dinner (~${dinnerCal} kcal).

CRITICAL RULES — read carefully:
1. Calorie counts must be NUTRITIONALLY ACCURATE for the exact portion you describe. Never inflate calories to hit a target.
2. To reach the calorie target, adjust PORTION SIZES (more grams, more ingredients, added healthy fats/complex carbs) — not the calorie number.
3. Example of what NOT to do: "3-egg veggie omelet = 750 kcal" — that is wrong (~300 kcal). Instead write "5-egg veggie omelet with 30g cheese, 1 avocado, 2 slices whole-grain toast = 750 kcal".
4. If a meal type is naturally low-calorie, increase portions or add calorie-dense sides (nut butter, olive oil, whole grains, cheese, nuts) until the calorie target is met.
5. "cal" field must equal what the described portion ACTUALLY contains.

LANGUAGE RULES:
- name_en: always in English
- name_tr: always in Turkish
- name_de: always in German
- name_fr: always in French
- name_es: always in Spanish
- portion: short human-readable description in English showing actual amounts (e.g. "5 eggs + 30g feta + 2 toast + ½ avocado"). Max 80 chars.
${IMAGE_QUERY_RULE}

RETURN ONLY JSON:
{
  "breakfast": { "name_en": "", "name_tr": "", "name_de": "", "name_fr": "", "name_es": "", "portion": "", "imageQuery": "", "cal": 0, "protein": 0, "carbs": 0, "fat": 0 },
  "lunch":     { "name_en": "", "name_tr": "", "name_de": "", "name_fr": "", "name_es": "", "portion": "", "imageQuery": "", "cal": 0, "protein": 0, "carbs": 0, "fat": 0 },
  "snack":     { "name_en": "", "name_tr": "", "name_de": "", "name_fr": "", "name_es": "", "portion": "", "imageQuery": "", "cal": 0, "protein": 0, "carbs": 0, "fat": 0 },
  "dinner":    { "name_en": "", "name_tr": "", "name_de": "", "name_fr": "", "name_es": "", "portion": "", "imageQuery": "", "cal": 0, "protein": 0, "carbs": 0, "fat": 0 }
}
`;

  const completion = await client.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: prompt }],
    response_format: { type: "json_object" },
  });

  return JSON.parse(completion.choices[0].message.content);
}

// ── AI ile tek öğün üret (swap için) ────────────────────────────────────────
async function generateOneMeal({ mealType, targetCal, language = "en", excludeName = "" }) {
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

  const excludeClause = excludeName
    ? `Suggest something different from "${excludeName}".`
    : "";

  const prompt = `
You are a registered dietitian. Suggest a single ${mealType} meal with approximately ${targetCal} kcal.
${excludeClause}
Healthy and practical.

CRITICAL: Calorie count must be nutritionally accurate for the exact portion described. Adjust portion sizes (grams, extra ingredients, healthy additions) to reach the target — never inflate the calorie number beyond what the food actually contains.

LANGUAGE RULES:
- name_en: always in English
- name_tr: always in Turkish
- name_de: always in German
- name_fr: always in French
- name_es: always in Spanish
- portion: short human-readable portion in English (e.g. "150g chicken + 80g rice"). Max 60 chars.
${IMAGE_QUERY_RULE}

RETURN ONLY JSON:
{ "name_en": "", "name_tr": "", "name_de": "", "name_fr": "", "name_es": "", "portion": "", "imageQuery": "", "cal": 0, "protein": 0, "carbs": 0, "fat": 0 }
`;

  const completion = await client.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: prompt }],
    response_format: { type: "json_object" },
  });

  return JSON.parse(completion.choices[0].message.content);
}

const MEAL_TYPES = ["breakfast", "lunch", "snack", "dinner"];

// İstemcinin yerel günü ("YYYY-MM-DD"). Sunucu UTC'de çalıştığı için gece yarısı
// civarında UTC tarihi kullanıcının gününden farklı olabiliyor; istemci gönderirse onu kullan.
function clientDay(req) {
  const d = (req.body && req.body.date) || (req.query && req.query.date);
  if (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  return new Date().toISOString().split("T")[0];
}

// Son N günde önerilen öğün isimlerini toplar (tekrar önlemek için)
async function recentMealNames(userId, excludeDate = null, days = 7) {
  const since = new Date();
  since.setDate(since.getDate() - days);
  const sinceStr = since.toISOString().split("T")[0];

  const docs = await DailySuggestion.find({
    userId,
    date: { $gte: sinceStr, ...(excludeDate ? { $ne: excludeDate } : {}) },
  });

  const names = new Set();
  for (const doc of docs) {
    for (const type of MEAL_TYPES) {
      const n = doc[type]?.name_en;
      if (n) names.add(n);
    }
  }
  return [...names];
}

// Öğün kalori oranları
const MEAL_RATIOS = { breakfast: 0.25, lunch: 0.35, snack: 0.10, dinner: 0.30 };

// ══════════════════════════════════════════════════════════════════════════════
// GET /api/daily-suggestion
// Bugünkü öneriyi getirir; yoksa AI ile üretir.
// Query: language, targetCal (kullanıcının manual hedefi varsa)
// ══════════════════════════════════════════════════════════════════════════════
router.get("/daily-suggestion", authMiddleware, async (req, res) => {
  try {
    const language = req.query.language || "en";
    const today = clientDay(req);

    // Bugün için kayıt zaten var mı?
    let doc = await DailySuggestion.findOne({ userId: req.userId, date: today });
    if (doc) {
      let dirty = false;
      // Eski kayıt snack içermiyorsa ekle
      if (!doc.snack || !doc.snack.name_en) {
        const snackCal = Math.round(doc.targetCal * 0.10);
        const snackMeal = await generateOneMeal({ mealType: "snack", targetCal: snackCal, language });
        doc.snack = { ...snackMeal, confirmed: false };
        doc.markModified("snack");
        dirty = true;
      }
      // Görsel özelliğinden önce oluşturulmuş kayıtlara görsel ekle (her kayıt için bir kez)
      const withNewImages = await attachMealImages(doc);
      withNewImages.forEach((type) => doc.markModified(type));
      if (dirty || withNewImages.length) await doc.save();
      return res.json({ suggestion: doc, cached: true });
    }

    // peek=1: sadece var olanı döndür, yenisini üretme
    if (req.query.peek === "1") return res.json({ suggestion: null });

    // Kalori hedefi: frontend'den gelen manuel hedef veya TDEE hesabı
    let targetCal = req.query.targetCal ? parseInt(req.query.targetCal, 10) : 0;
    if (!targetCal || isNaN(targetCal)) {
      const user = await User.findById(req.userId);
      targetCal = calcTDEE(user);
    }

    // Son 7 günün öğünlerini exclude et
    const excludeNames = await recentMealNames(req.userId, today);

    // AI ile üret
    const meals = await generateMeals({ targetCal, language, excludeNames });
    await attachMealImages(meals);

    doc = await DailySuggestion.create({
      userId: req.userId,
      date: today,
      targetCal,
      breakfast: meals.breakfast || {},
      lunch:     meals.lunch     || {},
      snack:     meals.snack     || {},
      dinner:    meals.dinner    || {},
    });

    return res.json({ suggestion: doc, cached: false });
  } catch (err) {
    console.error("daily-suggestion GET error:", err);
    return res.status(500).json({ error: "Öneri oluşturulamadı" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// POST /api/daily-suggestion/confirm
// Öğünü "yedim" olarak işaretle ve meals koleksiyonuna kaydet.
// Body: { mealType: "breakfast"|"lunch"|"snack"|"dinner" }
// ══════════════════════════════════════════════════════════════════════════════
router.post("/daily-suggestion/confirm", authMiddleware, async (req, res) => {
  try {
    const { mealType } = req.body;
    if (!MEAL_TYPES.includes(mealType)) {
      return res.status(400).json({ error: "Geçersiz öğün tipi" });
    }

    const today = clientDay(req);
    const doc = await DailySuggestion.findOne({ userId: req.userId, date: today });
    if (!doc) return res.status(404).json({ error: "Bugün için öneri bulunamadı" });

    const meal = doc[mealType];
    if (!meal || meal.confirmed) {
      return res.json({ success: true, alreadyConfirmed: true });
    }

    const todayDate = today;

    // Meals koleksiyonuna logla
    const created = await Meal.create({
      userId: req.userId,
      image: "ai-suggestion",
      date: todayDate,
      foods: [{
        name: meal.name_en || meal.name_tr,
        calories: meal.cal,
        protein: meal.protein,
        fat: meal.fat,
        carbs: meal.carbs,
        gramage: 0,
      }],
      totalCalories: meal.cal,
      totalProtein: meal.protein,
      totalFat: meal.fat,
      totalCarbs: meal.carbs,
      mealName: meal.name_en || meal.name_tr,
      mealType,
    });

    // Öneriyi confirmed olarak işaretle
    doc[mealType] = { ...meal.toObject(), confirmed: true };
    doc.markModified(mealType);
    await doc.save();

    return res.json({ success: true, meal: created });
  } catch (err) {
    console.error("daily-suggestion confirm error:", err);
    return res.status(500).json({ error: "Onaylanamadı" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// POST /api/daily-suggestion/swap
// Bir öğün için yeni AI önerisi üret.
// Body: { mealType, language? }
// ══════════════════════════════════════════════════════════════════════════════
router.post("/daily-suggestion/swap", authMiddleware, async (req, res) => {
  try {
    const { mealType, language = "en" } = req.body;
    if (!MEAL_TYPES.includes(mealType)) {
      return res.status(400).json({ error: "Geçersiz öğün tipi" });
    }

    const today = clientDay(req);
    const doc = await DailySuggestion.findOne({ userId: req.userId, date: today });
    if (!doc) return res.status(404).json({ error: "Bugün için öneri bulunamadı" });

    if (doc[mealType]?.confirmed) {
      return res.status(400).json({ error: "Onaylanmış öğün değiştirilemez" });
    }

    const mealTargetCal = Math.round(doc.targetCal * (MEAL_RATIOS[mealType] || 0.25));
    const recentNames = await recentMealNames(req.userId);
    const currentName = doc[mealType]?.name_en || doc[mealType]?.name_tr || "";
    const excludeNames = [...new Set([currentName, ...recentNames])].filter(Boolean).join(", ");

    const newMeal = await generateOneMeal({ mealType, targetCal: mealTargetCal, language, excludeName: excludeNames });
    newMeal.imageUrl = await findMealImage(newMeal);

    doc[mealType] = { ...newMeal, confirmed: false };
    doc.markModified(mealType);
    await doc.save();

    return res.json({ success: true, meal: doc[mealType], suggestion: doc });
  } catch (err) {
    console.error("daily-suggestion swap error:", err);
    return res.status(500).json({ error: "Değiştirilemedi" });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// POST /api/daily-suggestion/regenerate
// Tüm günü sıfırdan yeniden üret.
// Body: { language?, targetCal? }
// ══════════════════════════════════════════════════════════════════════════════
router.post("/daily-suggestion/regenerate", authMiddleware, async (req, res) => {
  try {
    const { language = "en", dietMode = "normal" } = req.body;
    let targetCal = req.body.targetCal ? parseInt(req.body.targetCal, 10) : 0;
    const today = clientDay(req);

    if (!targetCal || isNaN(targetCal)) {
      const user = await User.findById(req.userId);
      targetCal = calcTDEE(user);
    }

    // Son 7 günün öğünlerini exclude et (bugün dahil)
    const excludeNames = await recentMealNames(req.userId);

    const meals = await generateMeals({ targetCal, language, excludeNames, dietMode });
    await attachMealImages(meals);

    const doc = await DailySuggestion.findOneAndUpdate(
      { userId: req.userId, date: today },
      {
        targetCal,
        breakfast: { ...meals.breakfast, confirmed: false },
        lunch:     { ...meals.lunch,     confirmed: false },
        snack:     { ...meals.snack,     confirmed: false },
        dinner:    { ...meals.dinner,    confirmed: false },
      },
      { upsert: true, new: true }
    );

    return res.json({ suggestion: doc });
  } catch (err) {
    console.error("daily-suggestion regenerate error:", err);
    return res.status(500).json({ error: "Yenilenemedi" });
  }
});

export const dailySuggestionRoute = router;
