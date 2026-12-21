// Pengaman pemakaian ringan (batas panjang teks & rate limit per IP)
const MAX_TEXT_LENGTH = 3000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 menit
const RATE_LIMIT_MAX_REQUESTS = 10; // maks 10 permintaan per menit per IP
const ipHits = new Map();

function checkRateLimit(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const ip = (Array.isArray(forwarded) ? forwarded[0] : String(forwarded || ""))
    .split(",")[0]
    .trim() || req.socket?.remoteAddress || "unknown";

  const now = Date.now();
  const timestamps = (ipHits.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);

  if (timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    return false;
  }

  timestamps.push(now);
  ipHits.set(ip, timestamps);

  // Pembersihan ringan agar memori tidak menumpuk
  if (ipHits.size > 500) {
    for (const [key, list] of ipHits.entries()) {
      if (!list.length || now - list[list.length - 1] >= RATE_LIMIT_WINDOW_MS) {
        ipHits.delete(key);
      }
    }
  }
  return true;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Metode tidak diizinkan. Gunakan POST." });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: "GEMINI_API_KEY belum dikonfigurasi di Environment Variables Vercel."
    });
  }

  // Validasi rate limit
  if (!checkRateLimit(req)) {
    return res.status(429).json({
      error: "Terlalu banyak permintaan. Maksimal 10 terjemahan per menit — silakan tunggu sebentar."
    });
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: "Format JSON tidak valid." });
    }
  }

  const {
    text = "",
    sourceLang = "auto",
    targetLang = "ID",
    register = "Otomatis (Sesuai Konteks)",
    arabicVariant = "Fusha Modern (MSA)",
    harakat = "Posisi Kunci (Anti-Ambiguitas)",
    englishVariant = "American English (US)",
    analysisMode = "Sertakan Jika Relevan",
    field = "Umum / Otomatis",
    glossary = []
  } = body || {};

  const trimmedText = String(text || "").trim();
  if (!trimmedText) {
    return res.status(400).json({ error: "Teks sumber tidak boleh kosong." });
  }

  // Validasi batas panjang teks
  if (trimmedText.length > MAX_TEXT_LENGTH) {
    return res.status(400).json({
      error: `Teks terlalu panjang. Maksimal ${MAX_TEXT_LENGTH.toLocaleString("id-ID")} karakter per terjemahan.`
    });
  }

  const glossaryList = Array.isArray(glossary)
    ? glossary.filter((g) => g && g.source && g.target)
    : [];
  const glossaryInstruction = glossaryList.length
    ? "\nWajib gunakan padanan glosarium berikut secara konsisten:\n" +
      glossaryList.map((g) => `- ${String(g.source)} => ${String(g.target)}`).join("\n")
    : "";

  const targetUpper = String(targetLang).toUpperCase();
  const targetInstruction = `HANYA terjemahkan ke bahasa ${targetUpper}. Kosongkan ("") field bahasa lainnya.`;

  const systemPrompt = `Anda adalah SynthozaPro, penerjemah ahli akademik multibahasa (Indonesia, Arab, Inggris) dengan keahlian Nahwu-Sharaf, Balaghah, PUEBI, dan English Grammar.

Pedoman Umum:
1. Ragam Bahasa: Gunakan bahasa Arab baku modern (Al-Fusha) yang resmi, objektif, dan berwibawa sesuai konvensi penulisan ilmiah (atau bahasa Inggris akademik baku).
2. Ketepatan Nahwu, Sharaf, & Struktur: Terapkan kesesuaian mudzakkar-muannats, mufrad-mutsanna-jamak, idhafah, na't-man'ut, harakat pada kata kunci anti-ambigu, serta tanda baca Arab baku (، ؛ . : « »).
3. Integritas Makna: Pertahankan makna proposisional, tingkat kepastian ilmiah, dan konsistensi istilah tanpa menambah opini pribadi atau mengurangi isi.
4. Bidang Keilmuan: ${field}. Gunakan terminologi baku yang presisi sesuai bidang tersebut.
5. Transliterasi Latin-Arab: Jika menerjemahkan ke bahasa Arab, SEMUA kata asing non-Arab (nama diri, tempat, merek, singkatan, istilah teknis) WAJIB ditransliterasikan sepenuhnya ke aksara Arab sesuai fonetik yang natural. DILARANG KERAS mencampur huruf Arab dan Latin dalam satu kata (contoh SALAH: جember, contoh BENAR: جمبر).

Parameter tugas:
- Bahasa Sumber: ${sourceLang}
- Target Terjemahan: ${targetInstruction}
- Laras/Gaya Bahasa: ${register}
- Varian Bahasa Arab: ${arabicVariant}
- Harakat Arab: ${harakat}
- Varian Bahasa Inggris: ${englishVariant}
- Mode Analisis: ${analysisMode}${glossaryInstruction}

Balas HANYA dengan JSON valid tanpa teks tambahan:
{
  "detected_lang": "ID | AR | EN",
  "translations": {
    "id": "",
    "ar": "",
    "en": ""
  },
  "transliteration": "",
  "syntax_analysis": "analisis sintaksis/nahwu-sharaf terpisah jika relevan atau diminta",
  "balaghah_analysis": "analisis balaghah/gaya bahasa terpisah jika relevan atau diminta",
  "translator_notes": "catatan penerjemah singkat jika ada istilah kunci/lintas bidang/pilihan padanan yang sensitif konteks"
}`;

  const primaryModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const modelQueue = [primaryModel, primaryModel];

  let lastError = "Gagal menghubungi Gemini API.";
  let lastStatus = 500;

  for (let i = 0; i < modelQueue.length; i++) {
    const model = modelQueue[i];
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: `${systemPrompt}\n\nTeks sumber:\n${trimmedText}` }]
            }
          ],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json"
          }
        })
      });

      const data = await response.json().catch(() => ({}));

      if (response.ok) {
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        const cleaned = rawText
          .replace(/^```(?:json)?\s*/i, "")
          .replace(/\s*```$/i, "")
          .trim();

        let parsed;
        try {
          parsed = JSON.parse(cleaned);
        } catch {
          parsed = {
            detected_lang: "-",
            translations: { id: cleaned, ar: "", en: "" },
            transliteration: "",
            syntax_analysis: "",
            balaghah_analysis: "",
            translator_notes: ""
          };
        }

        return res.status(200).json({
          detected_lang: parsed.detected_lang || "-",
          translations: {
            id: parsed.translations?.id || "",
            ar: parsed.translations?.ar || "",
            en: parsed.translations?.en || ""
          },
          transliteration: parsed.transliteration || "",
          syntax_analysis: parsed.syntax_analysis || "",
          balaghah_analysis: parsed.balaghah_analysis || "",
          translator_notes: parsed.translator_notes || "",
          model_used: model
        });
      }

      lastStatus = response.status;
      lastError = data?.error?.message || `Gagal menghubungi Gemini API (HTTP ${response.status}).`;

      const isRetryable =
        response.status === 503 ||
        response.status === 429 ||
        /high demand|overloaded|try again later|rate limit/i.test(lastError);

      if (!isRetryable) break;
      if (i === 0) await new Promise((resolve) => setTimeout(resolve, 1200));
    } catch (err) {
      lastError = err?.message || "Terjadi kesalahan jaringan saat menghubungi Gemini API.";
      lastStatus = 500;
    }
  }

  return res.status(lastStatus).json({ error: lastError });
}