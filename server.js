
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

app.use(express.json({ limit: "1mb" }));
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
              "Create exactly 3 multiple-choice reading comprehension questions in Korean. " +
              "Use only the supplied passage. Do not invent facts. " +
              "Create 2 questions about explicit details and 1 question about the main idea or a reasonable inference. " +
              "Each question must have exactly 4 Korean answer choices and exactly 1 correct answer. " +
              "Distractors must be plausible but clearly incorrect according to the passage. " +
              "Explanations must be concise Korean explanations grounded in the passage. " +
              "answer_index must be zero-based: 0, 1, 2, or 3."
          },
          {
            role: "user",
            content:
              `학생 수준: ${level || "초중등"}\n\n` +
              `다음 승인된 영어 지문만 근거로 문제를 만들어 주세요.\n` +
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
          grammar_note: x.grammar_note || ""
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
