import express from "express";
import dotenv from "dotenv";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.use(express.json({ limit: "12mb" }));
app.use(express.static(path.join(__dirname, "public")));

const configured = Boolean(
  process.env.SUPABASE_URL &&
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const supabase = configured
  ? createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } }
    )
  : null;

function teacherOnly(req, res, next) {
  const expected = process.env.TEACHER_ACCESS_PASSWORD || "";
  const supplied = req.get("x-teacher-password") || "";

  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);

  if (!expected || !supplied || a.length !== b.length ||
      !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({
      error: "교사 인증에 실패했습니다."
    });
  }
  next();
}

function dbReady(res) {
  if (!supabase) {
    res.status(503).json({
      error: "Supabase 환경변수가 설정되지 않았습니다."
    });
    return false;
  }
  return true;
}

function slugify(s) {
  return String(s || "lesson")
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 45) || "lesson";
}

// AI 이해 문제 자동 생성
async function generateQuestions(items, level = "") {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY 환경변수가 없습니다.");
  }

  const approved = (items || [])
    .filter(x => x.approved === true && x.source)
    .map(x => ({
      source: x.source,
      translation: x.translation_draft || ""
    }));

  if (!approved.length) return [];

  const schema = {
    type: "object",
    properties: {
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            question: { type: "string" },
            choices: {
              type: "array",
              items: { type: "string" }
            },
            answer_index: { type: "integer" },
            explanation: { type: "string" }
          },
          required: [
            "question",
            "choices",
            "answer_index",
            "explanation"
          ],
          additionalProperties: false
        }
      }
    },
    required: ["questions"],
    additionalProperties: false
  };

  const response = await fetch(
    "https://api.openai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content:
              "You are an expert English reading teacher for Korean elementary and middle school students. " +
              "Create exactly 3 multiple-choice reading comprehension questions. " +
              "IMPORTANT: Write every question entirely in natural English. " +
              "Write all 4 answer choices entirely in English. " +
              "Do not use Korean in questions or answer choices. " +
              "Use English appropriate for the given students' level. " +
              "Use only the supplied English passage. Do not invent facts. " +
              "Create exactly 2 questions about explicit details and 1 question about the main idea or a reasonable inference. " +
              "Each question must have exactly 4 English answer choices and exactly 1 correct answer. " +
              "Distractors must be plausible but clearly incorrect according to the passage. " +
              "Write explanations in concise Korean for Korean students. " +
              "Explanations must be grounded in the supplied passage. " +
              "answer_index must be zero-based: 0, 1, 2, or 3."
          },
          {
            role: "user",
            content:
              `학생 수준: ${level || "초중등"}\n\n` +
              `다음 승인된 영어 지문만 근거로 영어 독해 문제를 만들어 주세요.\n` +
              JSON.stringify(approved)
          }
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "reading_understand_questions",
            strict: true,
            schema
          }
        },
        max_completion_tokens: 1800
      })
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      result.error?.message || "OpenAI 문제 생성 요청에 실패했습니다."
    );
  }

  const content = result.choices?.[0]?.message?.content;
  if (!content) throw new Error("AI 응답이 비어 있습니다.");

  const parsed = JSON.parse(content);
  const questions = parsed.questions;

  if (!Array.isArray(questions) || questions.length !== 3) {
    throw new Error("AI가 3개의 문제를 생성하지 못했습니다.");
  }

  for (const q of questions) {
    if (
      typeof q.question !== "string" ||
      !Array.isArray(q.choices) ||
      q.choices.length !== 4 ||
      !Number.isInteger(q.answer_index) ||
      q.answer_index < 0 ||
      q.answer_index > 3 ||
      typeof q.explanation !== "string"
    ) {
      throw new Error("생성된 문제의 형식이 올바르지 않습니다.");
    }
  }

  return questions;
}

async function saveGeneratedQuestions(slug, items, level) {
  const questions = await generateQuestions(items, level);

  const { error } = await supabase
    .from("reading_lessons")
    .update({
      understand_questions: questions,
      updated_at: new Date().toISOString()
    })
    .eq("slug", slug);

  if (error) throw error;
  return questions;
}

/* --------------------------------------------------
   교사 임시저장 API
   teacher_drafts 테이블 사용
   학생 공개용 reading_lessons와 완전히 분리
-------------------------------------------------- */

// 임시저장 목록
app.get("/api/teacher/drafts", teacherOnly, async (_req, res) => {
  if (!dbReady(res)) return;

  try {
    const { data, error } = await supabase
      .from("teacher_drafts")
      .select("id,title,level,created_at,updated_at")
      .order("updated_at", { ascending: false });

    if (error) throw error;

    res.set("Cache-Control", "no-store");
    res.json({
      ok: true,
      drafts: data || []
    });
  } catch (error) {
    console.error("임시저장 목록 오류:", error);
    res.status(500).json({
      error: "임시저장 목록을 불러오지 못했습니다."
    });
  }
});

// 임시저장 하나 불러오기
app.get("/api/teacher/drafts/:id", teacherOnly, async (req, res) => {
  if (!dbReady(res)) return;

  try {
    const { data, error } = await supabase
      .from("teacher_drafts")
      .select("id,title,level,items,created_at,updated_at")
      .eq("id", req.params.id)
      .single();

    if (error || !data) {
      return res.status(404).json({
        error: "임시저장 자료를 찾을 수 없습니다."
      });
    }

    res.set("Cache-Control", "no-store");
    res.json({
      ok: true,
      draft: data
    });
  } catch (error) {
    console.error("임시저장 불러오기 오류:", error);
    res.status(500).json({
      error: "임시저장 자료를 불러오지 못했습니다."
    });
  }
});

// 임시저장 생성 또는 업데이트
app.post("/api/teacher/drafts", teacherOnly, async (req, res) => {
  if (!dbReady(res)) return;

  try {
    const {
      id = null,
      title = "새 교재",
      level = "",
      items
    } = req.body || {};

    if (
      typeof title !== "string" ||
      !title.trim() ||
      title.length > 200 ||
      typeof level !== "string" ||
      level.length > 100 ||
      !Array.isArray(items) ||
      items.length === 0 ||
      items.length > 80
    ) {
      return res.status(400).json({
        error: "제목, 학습 대상, 1~80개 이내의 문장 자료를 확인해 주세요."
      });
    }

    if (items.some(item =>
      !item ||
      typeof item !== "object" ||
      typeof item.source !== "string" ||
      item.source.length > 2000
    )) {
      return res.status(400).json({
        error: "문장 자료 형식이 올바르지 않습니다."
      });
    }

    const payload = {
      title: title.trim(),
      level: level.trim(),
      items,
      updated_at: new Date().toISOString()
    };

    let data;
    let error;

    if (id) {
      const result = await supabase
        .from("teacher_drafts")
        .update(payload)
        .eq("id", id)
        .select("id,title,level,created_at,updated_at")
        .single();

      data = result.data;
      error = result.error;
    } else {
      const result = await supabase
        .from("teacher_drafts")
        .insert(payload)
        .select("id,title,level,created_at,updated_at")
        .single();

      data = result.data;
      error = result.error;
    }

    if (error) throw error;

    res.json({
      ok: true,
      draft: data
    });
  } catch (error) {
    console.error("임시저장 오류:", error);
    res.status(500).json({
      error: "임시저장에 실패했습니다."
    });
  }
});

// 임시저장 삭제
app.delete("/api/teacher/drafts/:id", teacherOnly, async (req, res) => {
  if (!dbReady(res)) return;

  try {
    const { error } = await supabase
      .from("teacher_drafts")
      .delete()
      .eq("id", req.params.id);

    if (error) throw error;

    res.json({ ok: true });
  } catch (error) {
    console.error("임시저장 삭제 오류:", error);
    res.status(500).json({
      error: "임시저장을 삭제하지 못했습니다."
    });
  }
});

// AI 문장별 번역 및 핵심 단어 빈칸 생성
app.post("/api/teacher/analyze", teacherOnly, async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) {
      return res.status(503).json({
        error: "OpenAI API 키가 설정되지 않았습니다."
      });
    }

    const { items, level = "초등 영어" } = req.body || {};

    if (!Array.isArray(items) || items.length === 0 || items.length > 80) {
      return res.status(400).json({
        error: "분석할 문장은 1~80개까지 입력할 수 있습니다."
      });
    }

    const sources = items.map((item) =>
      typeof item === "string" ? item : item?.source
    );

    if (sources.some((source) =>
      typeof source !== "string" ||
      !source.trim() ||
      source.length > 2000
    )) {
      return res.status(400).json({
        error: "문장 형식이 올바르지 않습니다."
      });
    }

    const response = await fetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.OPENAI_API_KEY}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [
            {
              role: "system",
              content:
                "You are an English teaching assistant. " +
                "Translate each English sentence into natural Korean " +
                "appropriate for the given student level. " +
                "Select 1 or 2 important vocabulary words from each sentence " +
                "that are useful for understanding its meaning. " +
                "Each selected word must appear exactly in the original sentence. " +
                "Give a short Korean meaning hint for each selected word. " +
                "Never rewrite, correct, summarize, or change the original English. " +
                "Return only a valid JSON object."
            },
            {
              role: "user",
              content:
                "Student level: " + level + "\n" +
                "Analyze these sentences. Preserve their order and index.\n" +
                "Return this JSON structure: " +
                '{"items":[{"index":0,"translation":"한국어 해석",' +
                '"blanks":[{"word":"영어 단어","hint":"한국어 뜻"}]}]}\n' +
                JSON.stringify(
                  sources.map((source, index) => ({
                    index,
                    source
                  }))
                )
            }
          ],
          response_format: {
            type: "json_object"
          },
          max_tokens: 6000
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("AI 분석 오류:", data);
      return res.status(502).json({
        error: data.error?.message || "AI 분석에 실패했습니다."
      });
    }

    const content = data.choices?.[0]?.message?.content;

    if (!content) {
      return res.status(502).json({
        error: "AI 분석 결과가 비어 있습니다."
      });
    }

    const parsed = JSON.parse(content);

    if (!Array.isArray(parsed.items)) {
      return res.status(502).json({
        error: "AI 분석 결과 형식이 올바르지 않습니다."
      });
    }

    const resultMap = new Map(
      parsed.items
        .filter((item) =>
          Number.isInteger(item.index) &&
          item.index >= 0 &&
          item.index < sources.length
        )
        .map((item) => [item.index, item])
    );

    const results = sources.map((source, index) => {
      const result = resultMap.get(index) || {};

      const blanks = Array.isArray(result.blanks)
        ? result.blanks
            .filter((blank) =>
              typeof blank.word === "string" &&
              typeof blank.hint === "string" &&
              source.includes(blank.word.trim()) &&
              blank.word.trim().length > 0
            )
            .slice(0, 2)
            .map((blank) => ({
              word: blank.word.trim(),
              hint: blank.hint.trim()
            }))
        : [];

      return {
        source,
        translation:
          typeof result.translation === "string"
            ? result.translation
            : "",
        blanks
      };
    });

    return res.json({
      success: true,
      items: results
    });

  } catch (error) {
    console.error("문장 분석 오류:", error);
    return res.status(500).json({
      error: "문장 분석 중 오류가 발생했습니다."
    });
  }
});

// 교재 사진에서 영어 문장 추출
app.post("/api/teacher/ocr", teacherOnly, async (req, res) => {
  if (!process.env.OPENAI_API_KEY) {
    return res.status(503).json({
      error: "OpenAI API 키가 설정되지 않았습니다."
    });
  }

  try {
    const { imageData } = req.body || {};

    if (
      typeof imageData !== "string" ||
      !/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(imageData)
    ) {
      return res.status(400).json({
        error: "JPG, PNG 또는 WEBP 사진을 올려 주세요."
      });
    }

    const base64 = imageData.split(",")[1] || "";

    if (base64.length > 10 * 1024 * 1024) {
      return res.status(413).json({
        error: "사진 용량이 너무 큽니다. 더 작은 사진으로 시도해 주세요."
      });
    }

    const response = await fetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [
            {
              role: "system",
              content:
                "You are an accurate OCR assistant for English textbooks. " +
                "Extract every visible English sentence in reading order. " +
                "Preserve the original spelling, punctuation, capitalization, " +
                "and sentence order. Do not translate, summarize, correct, " +
                "or invent text. Ignore page numbers, headers, and isolated " +
                "vocabulary lists. If a sentence is incomplete or unreadable, " +
                "include only the readable text and mark it for teacher review. " +
                "Return the result as a valid JSON object with a sentences array. " +
                "Return JSON only."
            },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "이 교재 사진에서 영어 본문 문장을 순서대로 추출해 주세요."
                },
                {
                  type: "image_url",
                  image_url: {
                    url: imageData,
                    detail: "high"
                  }
                }
              ]
            }
          ],
          response_format: {
            type: "json_object"
          },
          max_tokens: 3000
        })
      }
    );

    const result = await response.json();

    if (!response.ok) {
      throw new Error(
        result.error?.message || "사진 분석에 실패했습니다."
      );
    }

    const content = result.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("OCR 결과가 비어 있습니다.");
    }

    const parsed = JSON.parse(content);
    const sentences = parsed.sentences;

    if (
      !Array.isArray(sentences) ||
      sentences.some(x => typeof x !== "string")
    ) {
      throw new Error("문장 추출 결과 형식이 올바르지 않습니다.");
    }

    res.json({
      ok: true,
      sentences
    });

  } catch (error) {
    console.error("OCR error:", error.message);
    res.status(500).json({
      error: error.message || "사진에서 문장을 추출하지 못했습니다."
    });
  }
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    databaseConfigured: configured,
    aiConfigured: Boolean(process.env.OPENAI_API_KEY)
  });
});

// 교사 자료 저장 및 AI 문제 생성
app.post("/api/teacher/lessons", teacherOnly, async (req, res) => {
  if (!dbReady(res)) return;

  try {
    const { title, level = "", items } = req.body || {};

    if (
      typeof title !== "string" ||
      !title.trim() ||
      !Array.isArray(items) ||
      items.length > 80
    ) {
      return res.status(400).json({
        error: "제목과 1~80개 이내의 문장 자료가 필요합니다."
      });
    }

    if (items.some(x =>
      typeof x.source !== "string" ||
      typeof x.translation_draft !== "string" ||
      typeof x.approved !== "boolean"
    )) {
      return res.status(400).json({
        error: "각 문장에 source, translation_draft, approved 값이 필요합니다."
      });
    }

    const slug =
      `${slugify(title)}-${crypto.randomBytes(3).toString("hex")}`;

    const { data, error } = await supabase
      .from("reading_lessons")
      .insert({
        slug,
        title: title.trim(),
        level: String(level),
        items,
        understand_questions: []
      })
      .select("id,slug,title,level,updated_at")
      .single();

    if (error) throw error;

    let questions = [];
    let aiMessage = "";

    try {
      questions = await saveGeneratedQuestions(
        slug,
        items,
        String(level)
      );
    } catch (aiError) {
      console.error("AI generation error:", aiError.message);
      aiMessage = "자료는 저장되었지만 문제 자동 생성에 실패했습니다.";
    }

    res.json({
      ok: true,
      lesson: data,
      studentUrl: `/student/${slug}`,
      understand_questions: questions,
      aiMessage
    });

  } catch (e) {
    res.status(500).json({
      error: e.message || "저장 실패"
    });
  }
});

// 기존 자료 수정 및 문제 재생성
app.put("/api/teacher/lessons/:slug", teacherOnly, async (req, res) => {
  if (!dbReady(res)) return;

  try {
    const { title, level = "", items } = req.body || {};

    if (
      typeof title !== "string" ||
      !title.trim() ||
      !Array.isArray(items) ||
      items.length > 80
    ) {
      return res.status(400).json({
        error: "올바른 제목과 문장 목록이 필요합니다."
      });
    }

    const { data, error } = await supabase
      .from("reading_lessons")
      .update({
        title: title.trim(),
        level: String(level),
        items,
        understand_questions: [],
        updated_at: new Date().toISOString()
      })
      .eq("slug", req.params.slug)
      .select("id,slug,title,level,updated_at")
      .single();

    if (error) throw error;

    let questions = [];
    let aiMessage = "";

    try {
      questions = await saveGeneratedQuestions(
        req.params.slug,
        items,
        String(level)
      );
    } catch (aiError) {
      console.error("AI generation error:", aiError.message);
      aiMessage = "자료는 수정되었지만 문제 자동 생성에 실패했습니다.";
    }

    res.json({
      ok: true,
      lesson: data,
      studentUrl: `/student/${data.slug}`,
      understand_questions: questions,
      aiMessage
    });

  } catch (e) {
    res.status(500).json({
      error: e.message || "수정 실패"
    });
  }
});

// 문제 생성 실패 시 교사가 다시 생성할 수 있는 기능
app.post(
  "/api/teacher/lessons/:slug/generate-understand",
  teacherOnly,
  async (req, res) => {
    if (!dbReady(res)) return;

    try {
      const { data, error } = await supabase
        .from("reading_lessons")
        .select("slug,items,level")
        .eq("slug", req.params.slug)
        .single();

      if (error || !data) {
        return res.status(404).json({
          error: "학습 자료를 찾을 수 없습니다."
        });
      }

      const questions = await saveGeneratedQuestions(
        data.slug,
        data.items || [],
        data.level || ""
      );

      res.json({ ok: true, questions });

    } catch (e) {
      res.status(500).json({
        error: e.message || "문제 생성 실패"
      });
    }
  }
);

// 학생에게 승인된 문장과 생성된 문제 전달
app.get("/api/student/lessons/:slug", async (req, res) => {
  if (!dbReady(res)) return;

  try {
    const { data, error } = await supabase
      .from("reading_lessons")
      .select("slug,title,level,items,understand_questions,updated_at")
      .eq("slug", req.params.slug)
      .single();

    if (error || !data) {
      return res.status(404).json({
        error: "학습 자료를 찾을 수 없습니다."
      });
    }

    res.set("Cache-Control", "no-store");

    res.json({
      slug: data.slug,
      title: data.title,
      level: data.level,
      items: (data.items || [])
        .filter(x => x.approved === true)
        .map(x => ({
          source: x.source,
          translation: x.translation_draft,
          vocabulary: x.vocabulary || [],
          grammar_note: x.grammar_note || "",
          blanks: Array.isArray(x.blanks) ? x.blanks : []
        })),
      understand_questions: data.understand_questions || [],
      updated_at: data.updated_at
    });

  } catch (e) {
    res.status(500).json({
      error: "자료를 불러오지 못했습니다."
    });
  }
});

app.get("/student/:slug", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "student.html"));
});

app.listen(PORT, () => {
  console.log(`GnB Reading Lab: http://localhost:${PORT}`);
});
