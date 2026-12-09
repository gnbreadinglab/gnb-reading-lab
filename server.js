import express from "express";
import dotenv from "dotenv";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

dotenv.config();
const app=express(), PORT=Number(process.env.PORT||3000);
const __dirname=path.dirname(fileURLToPath(import.meta.url));
app.use(express.json({limit:"1mb"}));
app.use(express.static(path.join(__dirname,"public")));

const configured=Boolean(process.env.SUPABASE_URL&&process.env.SUPABASE_SERVICE_ROLE_KEY);
const supabase=configured?createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}}):null;

function teacherOnly(req,res,next){
 const expected=process.env.TEACHER_ACCESS_PASSWORD||"";
 const supplied=req.get("x-teacher-password")||"";
 if(!expected||!supplied||!crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(expected))){
   return res.status(401).json({error:"교사 인증에 실패했습니다. 서버 비밀번호 설정을 확인하세요."});
 }
 next();
}
function dbReady(res){if(!supabase){res.status(503).json({error:"Supabase 환경변수가 설정되지 않았습니다."});return false}return true}
function slugify(s){return String(s||"lesson").toLowerCase().replace(/[^a-z0-9가-힣]+/g,"-").replace(/^-|-$/g,"").slice(0,45)||"lesson"}

app.get("/api/health",(_req,res)=>res.json({ok:true,databaseConfigured:configured}));

// 교사 저장: 승인된 항목과 초안을 모두 저장하되 학생 조회에서는 승인된 항목만 반환
app.post("/api/teacher/lessons",teacherOnly,async(req,res)=>{
 if(!dbReady(res))return;
 try{
  const {title,level="",items}=req.body||{};
  if(typeof title!=="string"||!title.trim()||!Array.isArray(items)||items.length>80)
    return res.status(400).json({error:"제목과 1~80개 이내의 문장 자료가 필요합니다."});
  if(items.some(x=>typeof x.source!=="string"||typeof x.translation_draft!=="string"||typeof x.approved!=="boolean"))
    return res.status(400).json({error:"각 문장에 source, translation_draft, approved 값이 필요합니다."});
  const slug=`${slugify(title)}-${crypto.randomBytes(3).toString("hex")}`;
  const {data,error}=await supabase.from("reading_lessons").insert({slug,title:title.trim(),level:String(level),items}).select("id,slug,title,level,updated_at").single();
  if(error)throw error;
  res.json({ok:true,lesson:data,studentUrl:`/student/${data.slug}`});
 }catch(e){res.status(500).json({error:e.message||"저장 실패"})}
});

// 기존 자료 수정
app.put("/api/teacher/lessons/:slug",teacherOnly,async(req,res)=>{
 if(!dbReady(res))return;
 try{
  const {title,level="",items}=req.body||{};
  if(typeof title!=="string"||!title.trim()||!Array.isArray(items)||items.length>80)
    return res.status(400).json({error:"올바른 제목과 문장 목록이 필요합니다."});
  const {data,error}=await supabase.from("reading_lessons").update({title:title.trim(),level:String(level),items,updated_at:new Date().toISOString()}).eq("slug",req.params.slug).select("id,slug,title,level,updated_at").single();
  if(error)throw error;
  res.json({ok:true,lesson:data,studentUrl:`/student/${data.slug}`});
 }catch(e){res.status(500).json({error:e.message||"수정 실패"})}
});

// 학생 공개 API: 승인된 문장만 전달
app.get("/api/student/lessons/:slug",async(req,res)=>{
 if(!dbReady(res))return;
 try{
  const {data,error}=await supabase.from("reading_lessons").select("slug,title,level,items,updated_at").eq("slug",req.params.slug).single();
  if(error||!data)return res.status(404).json({error:"학습 자료를 찾을 수 없습니다."});
  res.set("Cache-Control","no-store");
  res.json({slug:data.slug,title:data.title,level:data.level,items:(data.items||[]).filter(x=>x.approved===true).map(x=>({source:x.source,translation:x.translation_draft,vocabulary:x.vocabulary||[],grammar_note:x.grammar_note||""})),updated_at:data.updated_at});
 }catch(e){res.status(500).json({error:"자료를 불러오지 못했습니다."})}
});

app.get("/student/:slug",(_req,res)=>res.sendFile(path.join(__dirname,"public","student.html")));
app.listen(PORT,()=>console.log(`GnB Reading Lab: http://localhost:${PORT}`));
