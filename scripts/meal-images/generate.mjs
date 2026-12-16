// Günlük plan öğün görsel kataloğu üretici.
// Kullanım (proje kökünden):  node scripts/meal-images/generate.mjs [--force] [anahtar1 anahtar2 ...]
// Orijinaller scripts/meal-images/out/<anahtar>.jpg olarak kaydedilir; var olanlar atlanır (--force ile yeniden üretilir).
// Sonra uygulama için küçült:  python scripts/meal-images/resize.py
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import OpenAI from "openai";
import { MEAL_IMAGE_CATALOG } from "../../utils/mealImageCatalog.js";

// override: Windows'ta aynı isimde eski bir ortam değişkeni olsa bile .env'deki anahtar kullanılsın
dotenv.config({ override: true, quiet: true });

const OUT_DIR = path.join(process.cwd(), "scripts", "meal-images", "out");
// Sırayla denenir; hesapta erişilemeyen/kaldırılmış model atlanır
const MODELS = ["gpt-image-2", "gpt-image-1-mini", "gpt-image-1"];
const CONCURRENCY = 4;
const MAX_RETRIES = 4;

// Tüm görsellerde aynı tarz: katalog tutarlı görünsün
const STYLE =
  "Professional food photography, shot from a 45-degree angle. Served on a single plain off-white ceramic plate or bowl " +
  "on a light beige stone table. Soft natural daylight from the left, gentle shadows, shallow depth of field. " +
  "Minimal props, no hands, no people, no text, no logos, no cutlery clutter. Realistic home-cooked portion, appetizing, " +
  "warm natural colors. The dish fills most of the frame.";

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, maxRetries: 0 });

const args = process.argv.slice(2);
const force = args.includes("--force");
const only = args.filter((a) => !a.startsWith("--"));
const dishes = only.length ? MEAL_IMAGE_CATALOG.filter((d) => only.includes(d.key)) : MEAL_IMAGE_CATALOG;

fs.mkdirSync(OUT_DIR, { recursive: true });

let model = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function generate(dish) {
  const file = path.join(OUT_DIR, `${dish.key}.jpg`);
  if (!force && fs.existsSync(file)) return { key: dish.key, skipped: true };

  const prompt = `A photo of ${dish.prompt}. ${STYLE}`;
  const candidates = model ? [model] : MODELS;

  for (const m of candidates) {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await client.images.generate({
          model: m,
          prompt,
          size: "1024x1024",
          quality: "low",
          output_format: "jpeg",
          output_compression: 82,
          n: 1,
        });
        model = m; // çalışan ilk modelde kal
        fs.writeFileSync(file, Buffer.from(res.data[0].b64_json, "base64"));
        console.log(`✓ ${dish.key}`);
        return { key: dish.key, model: m, usage: res.usage };
      } catch (err) {
        const msg = err?.error?.message || err.message;
        if (err?.status === 401) {
          console.error(`OpenAI anahtarı geçersiz (.env içindeki OPENAI_API_KEY): ${msg.slice(0, 80)}`);
          process.exit(1);
        }
        // Hız sınırı / geçici sunucu hatası → bekle, tekrar dene
        if ((err?.status === 429 || err?.status >= 500) && attempt < MAX_RETRIES) {
          const wait = 15000 * (attempt + 1);
          console.log(`  … ${dish.key}: ${err.status}, ${wait / 1000} sn bekleniyor`);
          await sleep(wait);
          continue;
        }
        // Model yok/erişim yok → sonraki modeli dene
        if (!model && /model|not found|does not exist|access|verified/i.test(msg)) {
          console.log(`  · ${m} kullanılamıyor: ${msg.slice(0, 120)}`);
          break;
        }
        console.log(`✗ ${dish.key}: ${msg}`);
        return { key: dish.key, error: msg };
      }
    }
  }
  return { key: dish.key, error: "Hiçbir görsel modeli kullanılamadı" };
}

// İlk görseli tek başına üret (çalışan modeli bulmak için), sonra paralel devam et
const queue = dishes.filter((d) => force || !fs.existsSync(path.join(OUT_DIR, `${d.key}.jpg`)));
console.log(`Üretilecek: ${queue.length} / katalog: ${dishes.length}`);
const results = [];
if (queue.length) results.push(await generate(queue.shift()));
async function worker() {
  while (queue.length) results.push(await generate(queue.shift()));
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));

const ok = results.filter((r) => r.model);
const failed = results.filter((r) => r.error);
const outTokens = ok.reduce((a, r) => a + (r.usage?.output_tokens || 0), 0);
console.log(`\nModel: ${model ?? "-"} | Üretilen: ${ok.length} | Hata: ${failed.length}`);
if (failed.length) console.log(`Başarısız: ${failed.map((r) => r.key).join(" ")}`);
if (outTokens) console.log(`Toplam çıktı token: ${outTokens}`);
console.log(`Klasör: ${OUT_DIR}`);
