import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {DatabaseSync} from 'node:sqlite';
import {fetchBrowserResource} from '@hentai-park/browser-worker';
import {tagLocales,storeTagPack} from './tag-packs.js';
import {TagPackRepository} from './tag-repository.js';
import {languages} from '@hentai-park/domain-model';
type Row=Record<string,unknown>;
const locales=tagLocales;
const targetCode=(locale:string)=>languages[locale as keyof typeof languages]?.translationId??locale;
let tsMapCache:Map<string,string>|undefined;
function traditionalToSimplified(text:string):string{
  if(!tsMapCache){
    const map=new Map<string,string>();
    const candidates=[
      new URL('../../../../assets/search/TSCharacters.txt',import.meta.url),
      new URL('../../../../../assets/search/TSCharacters.txt',import.meta.url),
      new URL('../../../assets/search/TSCharacters.txt',import.meta.url),
    ];
    for(const candidate of candidates){
      try{
        const raw=readFileSync(fileURLToPath(candidate),'utf8');
        for(const line of raw.split(/\r?\n/)){
          if(!line||line.startsWith('#'))continue;
          const tab=line.indexOf('\t');
          if(tab<=0)continue;
          const key=line.slice(0,tab);
          const value=line.slice(tab+1).trim().split(/\s+/)[0];
          if(key&&value)map.set(key,value);
        }
        break;
      }catch{}
    }
    tsMapCache=map;
  }
  if(!tsMapCache.size)return text;
  let out='';
  for(const ch of text)out+=tsMapCache.get(ch)??ch;
  return out;
}
const fail=(code:string,statusCode=400)=>Object.assign(new Error(code),{code,statusCode,publicError:true,causeCategory:['NETWORK','RATE_LIMITED'].includes(code)?'network':'validation',retryable:['NETWORK','RATE_LIMITED'].includes(code)});
type TranslationWaiter={resolve:(text:string)=>void;reject:(error:unknown)=>void;cleanup:()=>void};
type TranslationJob={key:string;text:string;locale:string;controller:AbortController;waiters:Set<TranslationWaiter>};
export class ContentTranslator {
  private active=0;private jobs:TranslationJob[]=[];private pending=new Map<string,TranslationJob>();private cache=new Map<string,{text:string;at:number}>();private rateLimitedUntil=0;
  constructor(private readonly transfer:(url:string,domains:string[],options:{signal:AbortSignal})=>Promise<Response>=fetchBrowserResource){}
  async translate(text:string,locale:string,signal?:AbortSignal):Promise<string>{
    if(!text||text.length>1000||!locales.includes(locale)||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))throw fail('BAD_REQUEST');signal?.throwIfAborted();
    const key=JSON.stringify([text,locale]),cached=this.cache.get(key);if(cached&&cached.at>Date.now()-900000)return cached.text;
    if(Date.now()<this.rateLimitedUntil)throw this.cooldownError();
    let job=this.pending.get(key);
    if(!job){if(this.jobs.length>=32)throw fail('RATE_LIMITED',429);job={key,text,locale,controller:new AbortController(),waiters:new Set()};this.pending.set(key,job);this.jobs.push(job);}
    const shared=job;
    return new Promise((resolve,reject)=>{const waiter:TranslationWaiter={resolve,reject,cleanup:()=>signal?.removeEventListener('abort',abort)};
      const abort=()=>{if(!shared.waiters.delete(waiter))return;waiter.cleanup();reject(fail('CANCELLED',499));if(!shared.waiters.size){shared.controller.abort();if(this.pending.get(key)===shared)this.pending.delete(key);const at=this.jobs.indexOf(shared);if(at>=0)this.jobs.splice(at,1);}};
      shared.waiters.add(waiter);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();this.pump();});
  }
  private cooldownError(){return Object.assign(fail('RATE_LIMITED',429),{details:{reason:'TRANSLATION_COOLDOWN',retryAfterSeconds:Math.max(1,Math.ceil((this.rateLimitedUntil-Date.now())/1000))}});}
  private finish(job:TranslationJob,text?:string,error?:unknown){if(this.pending.get(job.key)===job)this.pending.delete(job.key);for(const waiter of job.waiters){waiter.cleanup();error===undefined?waiter.resolve(text!):waiter.reject(error);}job.waiters.clear();}
  private pump(){while(Date.now()>=this.rateLimitedUntil&&this.active<2&&this.jobs.length){const job=this.jobs.shift()!;if(!job.waiters.size)continue;this.active++;
    void this.load(job.text,job.locale,job.controller.signal).then(text=>{job.controller.signal.throwIfAborted();if(this.cache.size>=512)this.cache.delete(this.cache.keys().next().value!);this.cache.set(job.key,{text,at:Date.now()});this.finish(job,text);}).catch(error=>{
      if((error as {details?:{upstreamStatus?:number}})?.details?.upstreamStatus===429){this.rateLimitedUntil=Date.now()+30000;for(const queued of this.jobs.splice(0))this.finish(queued,undefined,this.cooldownError());}
      this.finish(job,undefined,error);
    }).finally(()=>{this.active--;this.pump();});}}
  private async load(text:string,locale:string,signal?:AbortSignal){
    const tl = targetCode(locale);
    const target=new URL('https://translate.googleapis.com/translate_a/t');for(const [key,value]of Object.entries({client:'gtx',sl:'auto',tl,dt:'t',q:text}))target.searchParams.set(key,value);
    const response=await this.transfer(target.href,['translate.googleapis.com'],{signal:AbortSignal.any([AbortSignal.timeout(12000),...(signal?[signal]:[])])});if(!response.ok){await response.body?.cancel();throw Object.assign(fail(response.status===429?'RATE_LIMITED':'NETWORK',response.status===429?429:502),{details:{upstreamStatus:response.status,reason:response.status===429?'UPSTREAM_RATE_LIMITED':'UPSTREAM_HTTP'}});}
    const reader=response.body?.getReader(),chunks:Uint8Array[]=[];let size=0;try{if(reader)for(;;){const result=await reader.read();if(result.done)break;size+=result.value.length;if(size>512000)throw fail('PARSE',502);chunks.push(result.value);}}finally{await reader?.cancel().catch(()=>{});}
    let data:unknown;try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw fail('PARSE',502);}if(!Array.isArray(data)||!Array.isArray(data[0]))throw fail('PARSE',502);
    const rows = data[0];
    let translated = (typeof rows[0] === 'string' ? rows[0] :
      rows.map(part => Array.isArray(part) && typeof part[0] === 'string' ? part[0] : '').join('')).trim();
    if (!translated) throw fail('PARSE', 502);
    if (tl === 'zh-CN' || locale === 'zh-Hans') translated = traditionalToSimplified(translated);
    return translated;
  }
}
export function registerTranslationRoutes(router:FastifyInstance,db:DatabaseSync,signal:(request:FastifyRequest)=>AbortSignal|undefined){
  const repository=new TagPackRepository(db);router.get('/tag-packs/available',async request=>({...await repository.available(signal(request)),requestId:request.id}));router.post('/tag-packs/download',async request=>({...await repository.install(request.body,signal(request)),requestId:request.id}));
  const translator=new ContentTranslator();const enabled=()=>{const row=db.prepare("SELECT value_json FROM app_settings WHERE key='contentTranslationEnabled'").get();return row&&JSON.parse(String(row.value_json))===true;};
  router.post('/translate',async request=>{const body=request.body as Row;if(!enabled()||body?.confirmed!==true)throw fail('CONFIRM_REQUIRED',409);if(typeof body.text!=='string'||typeof body.locale!=='string')throw fail('BAD_REQUEST');return {text:await translator.translate(body.text,body.locale,signal(request)),locale:body.locale,requestId:request.id};});
  router.post('/search/translate',async request=>{const body=request.body as Row;if(!enabled()||body?.confirmed!==true)throw fail('CONFIRM_REQUIRED',409);if(typeof body.text!=='string'||!Array.isArray(body.locales)||!body.locales.length||body.locales.length>8||body.locales.some(value=>typeof value!=='string'||!locales.includes(value)))throw fail('BAD_REQUEST');const text=body.text;const results=await Promise.allSettled((body.locales as string[]).map(locale=>translator.translate(text,locale,signal(request))));return {translations:Object.fromEntries(results.flatMap((result,index)=>result.status==='fulfilled'?[[String((body.locales as string[])[index]),result.value]]:[])),failed:results.filter(result=>result.status==='rejected').length,requestId:request.id};});
  // 聚合搜索按站点语言定向翻译：请求方给出站点语言清单，常见词优先走内置词典，其余调用翻译并按站点分桶返回。
  router.post('/search/translate-for-sites',async request=>{
    const body=request.body as Row;if(body?.confirmed!==true)throw fail('CONFIRM_REQUIRED',409);
    if(typeof body.text!=='string'||!body.text.trim()||body.text.length>512)throw fail('BAD_REQUEST');
    if(!Array.isArray(body.sites)||!body.sites.length||body.sites.length>101)throw fail('BAD_REQUEST');
    const text=body.text.trim();
    const hasCjk=/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(text);
    const hasKana=/[\u3040-\u30ff]/.test(text);
    const hasHangul=/[\uac00-\ud7af\u1100-\u11ff]/.test(text);
    const looksLikeCode=!text.includes(' ')&&/\d/.test(text)&&(text.match(/[A-Za-z]/g)?.length??0)<=5;
    const script=hasCjk?'zh':hasKana?'ja':hasHangul?'ko':(/^[A-Za-z0-9\s'&.\-+]+$/.test(text)&&/[A-Za-z]/.test(text)&&!looksLikeCode)?'en':null;
    if(script===null)return {siteKeywords:{},failed:0,requestId:request.id};
    const curatedMap:Record<string,Record<string,string>>={
      '抖音':{en:'tiktok',ja:'ティックトック',ko:'틱톡'},
      '原神':{en:'genshin impact',ja:'原神',ko:'원신'},
      '牛头人':{en:'ntr',ja:'寝取り'},
      '黑丝':{en:'black stockings',ja:'黒スト'},
      '白丝':{en:'white stockings',ja:'白スト'},
      '丝袜':{en:'stockings',ja:'ストッキング'},
      '女仆':{en:'maid',ja:'メイド'},
      '人妻':{en:'milf',ja:'人妻'},
      '无码':{en:'uncensored',ja:'無修正'},
      '步兵':{en:'uncensored',ja:'無修正'},
      '有码':{en:'censored'},
      '骑兵':{en:'censored'},
      '里番':{en:'hentai'},
      '本子':{en:'doujinshi'},
      '巨乳':{en:'big breasts'},
      '百合':{en:'yuri'},
      '耽美':{en:'yaoi'},
      '中文字幕':{en:'chinese subtitle'},
    };
    const simplified=traditionalToSimplified(text);
    const targetsOf=(language:unknown):string[]=>{const raw=String(language??'').trim().toLowerCase();if(!raw)return [];const base=raw.split(/[-_]/)[0]!;
      let list:string[];
      if(base==='zh'||base==='chinese')list=['hant','tw','hk','mo'].some(part=>raw.includes(part))?['zh-Hant']:['zh-Hans'];
      else if(base==='multi')list=['en','ja'];
      else if(base==='ja'||base==='japanese')list=['ja'];
      else if(base==='ko'||base==='korean')list=['ko'];
      else if(base==='en'||base==='english')list=['en'];
      else if(base==='es'||base==='spanish')list=['es'];
      else if(base==='ru'||base==='russian')list=['ru'];
      else if(base==='ar'||base==='arabic')list=['ar'];
      else list=['en'];
      return list.filter(target=>!(script==='zh'&&target==='zh-Hans')&&target!==script);};
    const sites=(body.sites as Array<{source?:unknown;language?:unknown}>).map(site=>({source:String(site.source??''),targets:targetsOf(site.language)}));
    const needed=[...new Set(sites.flatMap(site=>site.targets))];
    const translated=new Map<string,string>();
    const pending:string[]=[];
    const curated=curatedMap[simplified];
    for(const locale of needed){
      const code=targetCode(locale);
      const hit=curated?.[code]??curated?.[locale];
      if(hit)translated.set(locale,hit);
      else pending.push(locale);
    }
    let failed=0;
    if(pending.length&&enabled()){
      const results=await Promise.allSettled(pending.map(locale=>translator.translate(text,locale,signal(request))));
      results.forEach((result,index)=>{
        if(result.status==='fulfilled'){
          const locale=pending[index]!;
          const raw=result.value.trim();
          translated.set(locale,(locale==='en'&&/^tik\s+tok$/i.test(raw))?'tiktok':raw);
        }else{
          failed++;
        }
      });
    }
    const siteKeywords:Record<string,string[]>=Object.create(null);
    for(const site of sites){
      const extras=site.targets.map(target=>translated.get(target)).filter((word):word is string=>Boolean(word));
      if(extras.length)siteKeywords[site.source]=[...new Set([text,...extras])];
    }
    return {siteKeywords,failed,requestId:request.id};
  });
  router.get('/tag-packs',async request=>({items:db.prepare('SELECT source,locale,version,updated_at FROM tag_translation_packs ORDER BY source,locale').all(),requestId:request.id}));
  router.get('/tag-packs/:source/:locale',async request=>{const p=request.params as Row;const row=db.prepare('SELECT payload_json FROM tag_translation_packs WHERE source=? AND locale=?').get(String(p.source),String(p.locale));if(!row)throw fail('NOT_FOUND',404);return {...JSON.parse(String(row.payload_json)),requestId:request.id};});
  router.post('/tag-packs',async request=>({...storeTagPack(db,request.body),requestId:request.id}));
  router.delete('/tag-packs/:source/:locale',async request=>{const p=request.params as Row;db.prepare('DELETE FROM tag_translation_packs WHERE source=? AND locale=?').run(String(p.source),String(p.locale));return {deleted:true,requestId:request.id};});
}
