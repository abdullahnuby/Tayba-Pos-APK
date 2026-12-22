import { useEffect, useRef, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Mic, Square, Volume2 } from 'lucide-react'
import { parseVoiceCommand, voiceScore } from '@/lib/voice-search'
import type { Product, Variant } from './sales-types'

type Candidate={product:Product;variant:Variant;score:number}
export function VoiceSearchDialog({open,onOpenChange,products,total,onPick}:{open:boolean;onOpenChange:(v:boolean)=>void;products:Product[];total:number;onPick:(v:Variant,name:string,qty:number,unit:string)=>void}){
 const [listening,setListening]=useState(false);const [transcript,setTranscript]=useState('');const [error,setError]=useState('');const [candidates,setCandidates]=useState<Candidate[]>([]);const [qty,setQty]=useState(1);const [unit,setUnit]=useState('piece');const recRef=useRef<any>(null)
 useEffect(()=>()=>{try{recRef.current?.stop()}catch{}},[])
 function start(){
  const Recognition=(window as any).SpeechRecognition||(window as any).webkitSpeechRecognition
  if(!Recognition){setError('الصوت غير مدعوم على هذا المتصفح. استخدم البحث أو الباركود.');return}
  const rec=new Recognition();recRef.current=rec;rec.lang='ar-EG';rec.interimResults=false;rec.maxAlternatives=3
  rec.onstart=()=>{setListening(true);setError('')}
  rec.onerror=(e:any)=>{setListening(false);setError(e.error==='not-allowed'?'اسمح بالميكروفون من المتصفح أولًا.':'تعذر سماع الصوت، جرّب تاني أو ابحث يدويًا.')}
  rec.onend=()=>setListening(false)
  rec.onresult=(e:any)=>{const text=e.results?.[0]?.[0]?.transcript||'';setTranscript(text);const parsed=parseVoiceCommand(text);setQty(parsed.quantity);setUnit(parsed.unit);const ranked=products.flatMap(product=>product.variants.filter(v=>v.quantity>0).map(variant=>({product,variant,score:voiceScore(parsed.query,`${product.name} ${variant.size||''} ${variant.color||''} ${variant.sku}`)}))).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).slice(0,3);setCandidates(ranked);if(!ranked.length)setError('ما لقيناش صنف مطابق. جرّب اسم أقصر.')}
  try{rec.start()}catch{setError('تعذر تشغيل الميكروفون.')}
 }
 function readTotal(){if(!('speechSynthesis' in window))return;const u=new SpeechSynthesisUtterance(`الإجمالي ${total} جنيه`);u.lang='ar-EG';speechSynthesis.cancel();speechSynthesis.speak(u)}
 return <Dialog open={open} onOpenChange={v=>{if(!v){try{recRef.current?.stop()}catch{}}onOpenChange(v)}}><DialogContent className="rounded-3xl"><DialogHeader><DialogTitle>بحث بالصوت</DialogTitle></DialogHeader>
 <p className="text-xs text-muted-foreground">اضغط واتكلم جملة قصيرة، مثل: «ضيف اتنين شراب أطفال». الصوت يتحول لنص بخدمة المتصفح، ومفيش إضافة من غير لمستك.</p>
 <div className="flex gap-2"><Button className="h-12 flex-1" onClick={listening?()=>recRef.current?.stop():start}>{listening?<><Square/> إيقاف… بنسمعك</>:<><Mic/> اتكلم</>}</Button><Button variant="outline" className="h-12" onClick={readTotal}><Volume2/> اقرأ الإجمالي</Button></div>
 {transcript&&<div className="rounded-xl bg-muted p-3 text-sm">سمعنا: <b>{transcript}</b> · كمية {qty}{unit!=='piece'?' · وحدة '+unit:''}</div>}
 {error&&<p className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
 <div className="space-y-2">{candidates.map(({product,variant})=> <button key={variant.id} className="flex w-full items-center justify-between gap-2 rounded-2xl border p-3 text-right hover:border-primary" onClick={()=>{onPick(variant,product.name,qty,unit);onOpenChange(false)}}><span><b className="block">{product.name}</b><small className="text-muted-foreground">{variant.size||'مقاس عام'}{variant.color?' · '+variant.color:''} · {variant.quantity} متاح</small></span><b className="text-primary">{variant.sellPrice} ج.م</b></button>)}</div>
 </DialogContent></Dialog>
}
