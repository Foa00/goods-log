const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid=()=>crypto.randomUUID?crypto.randomUUID():'id-'+Date.now()+'-'+Math.random().toString(16).slice(2);
const yen=n=>n==null||n===''||isNaN(n)?'—':'¥'+Number(n).toLocaleString('ja-JP');
const pad=n=>String(n).padStart(2,'0');
const dateKey=d=>{const x=new Date(d);return `${x.getFullYear()}-${pad(x.getMonth()+1)}-${pad(x.getDate())}`};
const monthKey=d=>{const x=new Date(d);return `${x.getFullYear()}-${pad(x.getMonth()+1)}`};
const fmtDate=v=>{if(!v)return'—';const d=new Date(v);if(isNaN(d))return v;return `${d.getMonth()+1}月${d.getDate()}日`};
const fmtDateTime=v=>{if(!v)return'—';const d=new Date(v);if(isNaN(d))return v;const t=(d.getHours()||d.getMinutes())?` ${pad(d.getHours())}:${pad(d.getMinutes())}`:'';return `${d.getMonth()+1}月${d.getDate()}日${t}`};
const toLocalInput=v=>{if(!v)return'';const d=new Date(v);if(isNaN(d))return'';return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`};
const fromLocalInput=v=>v?new Date(v).toISOString():'';
const REMINDER_OPTIONS=[['','既定'],['none','なし'],['0','開始時刻'],['10','10分前'],['30','30分前'],['60','1時間前'],['1440','1日前'],['10080','1週間前']];
const REMINDER_UNITS=[[10080,'週間'],[1440,'日'],[60,'時間'],[1,'分']];
const reminderLabel=v=>{if(v==null||v==='')return'既定';const n=Number(v);if(n<0)return'なし';const preset=REMINDER_OPTIONS.find(([k])=>k===String(v));if(preset)return preset[1];for(const[u,l]of REMINDER_UNITS)if(n>0&&n%u===0)return`${n/u}${l}前`;return`${n}分前`};
const isPresetReminder=v=>v==null||v===''||Number(v)<0||REMINDER_OPTIONS.some(([k])=>k===String(v));
const reminderCustomParts=v=>{const n=Math.max(0,Number(v)||0);for(const[u]of REMINDER_UNITS)if(n>0&&n%u===0)return[n/u,u];return[n||45,1]};
const fmtEventRange=i=>{if(!i.eventAt)return'—';const a=fmtDateTime(i.eventAt);if(!i.eventEndAt)return i.allDay?`${fmtDate(i.eventAt)}（終日）`:a;const same=dateKey(i.eventAt)===dateKey(i.eventEndAt);if(i.allDay)return same?`${fmtDate(i.eventAt)}（終日）`:`${fmtDate(i.eventAt)}〜${fmtDate(i.eventEndAt)}（終日）`;const e=new Date(i.eventEndAt);return same?`${a}〜${pad(e.getHours())}:${pad(e.getMinutes())}`:`${a}〜${fmtDateTime(i.eventEndAt)}`};

/* ---------- グッズ項目定義（唯一の定義） ----------
   key: 端末内キー / cloud: Firestore名 / type: 型 / label: 表示名 / def: 初期値
   search: 検索対象 / form: 編集フォーム項目 / detail: 詳細表示（online|local|both）
   blankItem・toCloud・fromCloud・書き出し/読み込み・詳細・不足判定・検索は
   すべてこの表から導く。項目を増やすときはここに1行足すだけでよい。 */
const STATUS_TO_CLOUD={'予定':'planned','配送待ち':'waiting','購入済':'purchased','到着済':'arrived'};
const STATUS_FROM_CLOUD=Object.fromEntries(Object.entries(STATUS_TO_CLOUD).map(([k,v])=>[v,k]));
const ITEM_FIELDS=[
 {key:'name',cloud:'name',type:'string',label:'商品名',def:'',search:true,form:true,correction:true},
 {key:'work',cloud:'work',type:'string',label:'作品',def:'',search:true,form:true,correction:true},
 {key:'price',cloud:'price',type:'price',label:'値段',def:'',form:true,correction:true},
 {key:'quantity',cloud:'quantity',type:'quantity',label:'個数',def:1,form:true,detail:'both',correction:true},
 {key:'image',cloud:'imageUrl',cloudData:'imageData',type:'image',label:'画像',def:''},
 {key:'themeColor',cloud:'themeColor',type:'string',label:'テーマ色',def:'#9fd0ff'},
 {key:'method',cloud:'purchaseMethod',type:'method',label:'購入方法',def:'online',correction:true,aliases:['purchaseMethod']},
 {key:'status',cloud:'status',type:'status',label:'状態',def:'予定',form:true,correction:true},
 {key:'saleStartAt',cloud:'saleStartAt',type:'datetime',label:'販売開始',def:'',form:true,detail:'online',correction:true},
 {key:'purchaseAt',cloud:'purchaseDate',type:'datetime',label:'購入日',def:'',form:true,detail:'online',dateOnly:true,correction:true,aliases:['purchaseDate']},
 {key:'deliveryAt',cloud:'deliveryDate',type:'datetime',label:'配送予定',def:'',form:true,detail:'online',dateOnly:true,correction:true,aliases:['deliveryDate']},
 {key:'deliveryText',cloud:'deliveryEstimateText',type:'string',label:'配送時期',def:'',form:true,correction:true,aliases:['deliveryEstimateText']},
 {key:'eventAt',cloud:'localDateTime',type:'datetime',label:'日時',def:'',form:true,detail:'local',correction:true,aliases:['localDateTime']},
 {key:'eventEndAt',cloud:'localEndDateTime',type:'datetime',label:'終了',def:'',form:true,aliases:['localEndDateTime']},
 {key:'allDay',cloud:'allDay',type:'boolean',label:'終日',def:false},
 {key:'place',cloud:'place',type:'string',label:'場所',def:'',search:true,form:true,detail:'both',correction:true},
 {key:'shop',cloud:'shop',type:'string',label:'店名',def:'',search:true,form:true,detail:'both',correction:true},
 {key:'orderNumber',cloud:'orderNumber',type:'string',label:'注文番号',def:'',search:true,form:true,detail:'both',correction:true},
 {key:'sourceUrl',cloud:'sourceUrl',type:'url',label:'商品ページ',def:'',search:true,form:true,detail:'both',correction:true},
 {key:'reminderMinutes',cloud:'reminderMinutes',type:'reminder',label:'リマインド',def:null,form:true,detail:'both'},
 {key:'memo',cloud:'memo',type:'text',label:'メモ',def:'',search:true,form:true,detail:'both',correction:true},
 {key:'mailId',cloud:'sourceMailId',type:'string',label:'メールID',def:'',aliases:['sourceMailId']},
 {key:'createdAt',cloud:'createdAt',type:'datetime',label:'登録日',def:()=>new Date().toISOString()},
 {key:'updatedAt',cloud:'updatedAt',type:'datetime',label:'更新日',def:()=>new Date().toISOString()},
 {key:'deletedAt',cloud:'deletedAt',type:'datetime',label:'削除日',def:''},
 {key:'manualFields',cloud:'manualFields',type:'manual',label:'手動編集',def:()=>({})},
];
const FIELD_BY_KEY=Object.fromEntries(ITEM_FIELDS.map(f=>[f.key,f]));
const fieldLabel=key=>FIELD_BY_KEY[key]?.label||key;
const fieldDefault=f=>typeof f.def==='function'?f.def():f.def;
function normalizeManualFields(v,fallbackAt=''){
 const out={};
 if(Array.isArray(v)){for(const k of v)if(FIELD_BY_KEY[k])out[k]=fallbackAt||''}
 else if(v&&typeof v==='object'){for(const [k,t] of Object.entries(v))if(FIELD_BY_KEY[k])out[k]=t?.toDate?t.toDate().toISOString():String(t||'')}
 return out;
}
function mergeManualFields(a,b){
 const out={...normalizeManualFields(a)};
 for(const [k,t] of Object.entries(normalizeManualFields(b)))if(!(k in out)||String(t)>String(out[k]))out[k]=t;
 return out;
}
function coerceValue(f,v){
 if(v===undefined||v===null)return fieldDefault(f);
 switch(f.type){
  case 'price':{if(v==='')return'';const n=Number(String(v).replace(/[^0-9.-]/g,''));return isNaN(n)?'':n}
  case 'quantity':{const n=Math.floor(Number(v));return isNaN(n)||n<1?1:Math.min(n,9999)}
  case 'boolean':return v===true||v==='true'||v===1;
  case 'reminder':{if(v==='')return null;const n=Number(v);return isNaN(n)?null:n}
  case 'datetime':{if(v==='')return'';const d=v?.toDate?v.toDate():new Date(v);return isNaN(d)?'':d.toISOString()}
  case 'method':return v==='local'?'local':'online';
  case 'status':return String(v).trim()||fieldDefault(f);
  case 'manual':return normalizeManualFields(v);
  case 'text':return String(v);
  default:return String(v).trim();
 }
}
function normalizeItem(raw={}){
 const src=raw&&typeof raw==='object'?raw:{};
 const out={id:src.id||uid()};
 for(const f of ITEM_FIELDS){
  let v=src[f.key];
  if(v===undefined&&f.key==='image')v=src.image||src.imageData||src.imageUrl;
  if(v===undefined&&f.aliases)for(const a of f.aliases)if(src[a]!==undefined){v=src[a];break}
  out[f.key]=f.type==='manual'?normalizeManualFields(v,src.updatedAt?.toDate?src.updatedAt.toDate().toISOString():String(src.updatedAt||'')):coerceValue(f,v);
 }
 return out;
}
function blankItem(){const now=new Date().toISOString();return normalizeItem({id:uid(),createdAt:now,updatedAt:now})}
const valuesEqual=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function isEmptyValue(f,v){
 if(f.type==='quantity')return !(Number(v)>=1);
 if(f.type==='boolean')return v!==true;
 if(f.type==='reminder'||f.type==='manual')return v==null||(typeof v==='object'&&!Object.keys(v).length);
 return v==null||String(v).trim()==='';
}
const isMissing=(item,key)=>isEmptyValue(FIELD_BY_KEY[key],item?.[key]);
function missingFields(item,keys){return (keys||ITEM_FIELDS.map(f=>f.key)).filter(k=>FIELD_BY_KEY[k]&&isMissing(item,k))}
const itemQuantity=item=>coerceValue(FIELD_BY_KEY.quantity,item?.quantity);
const itemTotal=item=>item?.price===''||item?.price==null||isNaN(item.price)?'':Number(item.price)*itemQuantity(item);
const itemTotalValue=item=>{const t=itemTotal(item);return t===''?0:t};
function priceLabel(item,detail=false){
 const total=itemTotal(item);if(total==='')return'—';
 const q=itemQuantity(item);if(q<=1)return yen(total);
 return detail?`${yen(total)}（${yen(item.price)} × ${q}個）`:`${yen(total)} ×${q}`;
}
const searchText=item=>ITEM_FIELDS.filter(f=>f.search).map(f=>String(item?.[f.key]??'')).join(' ').toLowerCase();
const DIFF_EXCLUDE=new Set(['createdAt','updatedAt','manualFields']);
function diffItemKeys(base,item){
 const a=normalizeItem(base),b=normalizeItem(item);
 return ITEM_FIELDS.filter(f=>f.cloud&&!DIFF_EXCLUDE.has(f.key)&&!valuesEqual(a[f.key],b[f.key])).map(f=>f.key);
}
const STATUS_RANK={'予定':0,'配送待ち':1,'購入済':2,'到着済':3};
const GENERIC_NAME_RE=/(まとめ発送予約対象商品|まとめ発送対象商品|予約対象商品|発送対象商品|対象商品|購入者限定)/;
const normNameKey=v=>String(v||'').normalize('NFKC').toLowerCase().replace(/[\s　・:：!！?？「」『』【】\[\]()（）\-_~〜.,、。/\\|｜'"&＆+＋*＊#＃@＠]/g,'');
function nameCompatible(base,cand){
 if(!cand.name||GENERIC_NAME_RE.test(cand.name))return false;
 if(normNameKey(base.name)===normNameKey(cand.name))return true;
 const issue=v=>String(v||'').match(/(\d{1,2})\s*月号/)?.[1];
 if(issue(base.name)&&issue(cand.name)&&issue(base.name)!==issue(cand.name))return false;
 const bareVol=v=>{const x=String(v||'').normalize('NFKC').replace(/\d{4}\s*年\s*\d{1,2}\s*月号/g,' ').replace(/\d{1,2}\s*月号/g,' ').replace(/\d{4}\s*年/g,' ').replace(/[A-Za-z]\d{2,}/g,' ').replace(/\d[\d,]*\s*円/g,' ').replace(/[A-Za-z]\d/g,' ');const m=x.match(/(?:^|[\s　・:：!！?？「」『』【】\[\]()（）\-_~〜.,、。/\\|｜'"&＆+＋*＊#＃@＠])(\d{1,3})(?=$|[\s　・:：!！?？「」『』【】\[\]()（）\-_~〜.,、。/\\|｜'"&＆+＋*＊#＃@＠巻号])/);return m?Number(m[1]):null};
 if(bareVol(base.name)!==null&&bareVol(cand.name)!==null&&bareVol(base.name)!==bareVol(cand.name))return false;
 const edToks=['タペストリー','小冊子','クリアファイル','デスクマット','アクリルジオラマ','アクリルスタンド','缶バッジ','キーホルダー','ポスター','フィギュア','ぬいぐるみ','リストバンド','設定資料集','画集'];
 const eA=edToks.filter(t=>String(base.name||'').includes(t)),eB=edToks.filter(t=>String(cand.name||'').includes(t));
 if(eA.length&&eB.length&&!eA.some(t=>eB.includes(t)))return false;
 const toks=String(base.name||'').split(/[\s　・:：!！?？「」『』\[\]()（）〜~\-―]/).filter(t=>t.length>=3&&!/(デスクマット|アクリル|タペストリー|リストバンド|チケット|フィギュア|缶バッジ|キーホルダー|ポスター|クリアファイル|資料集|セット)/.test(t));
 const hay=normNameKey(cand.name);
 return toks.filter(t=>hay.includes(normNameKey(t))).length>=2;
}
/* 正しい入力（本人が既存更新を選んだ／フォームで確認した）は既存値を
   上書きできる。凍結しない。ただし手入力項目と、別商品・総称名の
   入力は既存へ当てない。 */
function overlayKeys(base,cand,keys,opts={}){const out=normalizeItem(base);const c=normalizeItem(cand);const manual=normalizeManualFields(base.manualFields);const nameOk=nameCompatible(base,c);for(const k of keys){if(!FIELD_BY_KEY[k])continue;if(k==='status'){if((STATUS_RANK[c[k]]??0)>(STATUS_RANK[out[k]]??0))out[k]=c[k];continue}if(isEmptyValue(FIELD_BY_KEY[k],c[k]))continue;if(k==='name'&&!nameOk)continue;if(k==='work'&&c.work&&!normNameKey(base.name).includes(normNameKey(c.work))&&normNameKey(base.work)!==normNameKey(c.work))continue;if(k in manual&&!(opts.userEditedKeys||[]).includes(k))continue;out[k]=c[k]}out.id=base.id;out.createdAt=base.createdAt;return out}
function overlayNonEmpty(base,cand,opts={}){
 const out=normalizeItem(base),c=normalizeItem(cand);const manual=normalizeManualFields(base.manualFields);const nameOk=nameCompatible(base,c);
 const updateKeys=new Set(opts.confirmed&&nameOk?['name','work','price','quantity','shop','status','purchaseAt','deliveryAt','deliveryText','orderNumber']:[]);
 for(const f of ITEM_FIELDS){if(['createdAt','updatedAt','manualFields'].includes(f.key))continue;if(f.key==='status'){if((STATUS_RANK[c[f.key]]??0)>(STATUS_RANK[out[f.key]]??0))out[f.key]=c[f.key];continue}if(isEmptyValue(f,c[f.key]))continue;if(f.key in manual)continue;if(f.key==='name'&&!nameOk)continue;if(f.key==='work'&&c.work&&!normNameKey(base.name).includes(normNameKey(c.work))&&normNameKey(base.work)!==normNameKey(c.work))continue;if(!isEmptyValue(f,out[f.key])&&!updateKeys.has(f.key))continue;out[f.key]=c[f.key]}
 out.id=base.id;out.createdAt=base.createdAt;out.manualFields=mergeManualFields(base.manualFields,cand.manualFields);
 return out;
}
/* 同期スナップショットの取り込み: 手元の手動値がクラウド側の手動記録より新しければ
   古いクラウド値で上書きせず、手元を正として押し戻す対象（pushKeys）にする。 */
function mergeCloudItem(local,cloud){
 if(!local)return{item:cloud,pushKeys:[]};
 const item=normalizeItem(cloud),pushKeys=[];
 for(const f of ITEM_FIELDS){
  if(['createdAt','updatedAt','manualFields'].includes(f.key))continue;
  const lm=local.manualFields?.[f.key],cm=cloud.manualFields?.[f.key];
  if(lm===undefined)continue;
  if(cm!==undefined&&String(lm)<=String(cm))continue;
  if(cloud.updatedAt&&String(cloud.updatedAt)>String(lm))continue;
  if(!valuesEqual(local[f.key],cloud[f.key])){item[f.key]=local[f.key];pushKeys.push(f.key)}
  else if(!pushKeys.includes('manualFields'))pushKeys.push('manualFields');
 }
 item.manualFields=mergeManualFields(cloud.manualFields,local.manualFields);
 item.createdAt=cloud.createdAt||local.createdAt;
 item.updatedAt=pushKeys.length&&String(local.updatedAt)>String(cloud.updatedAt)?local.updatedAt:cloud.updatedAt;
 return{item,pushKeys};
}
function exportItem(item){const n=normalizeItem(item),out={id:n.id};for(const f of ITEM_FIELDS)out[f.key]=n[f.key];return out}
function importItem(raw){
 const cloudShaped=raw&&typeof raw==='object'&&('purchaseMethod' in raw||'imageUrl' in raw||'imageData' in raw||'deliveryDate' in raw||'purchaseDate' in raw||'localDateTime' in raw||'sourceMailId' in raw||STATUS_FROM_CLOUD[raw.status]);
 return cloudShaped?fromCloud(raw.id||uid(),raw):normalizeItem(raw);
}
function placeInfo(place){
 const raw=String(place||'').trim();if(!raw)return{name:'',href:'',isMap:false,domain:''};
 const m=raw.match(/https?:\/\/[^\s<>"']+/i);
 if(!m)return{name:raw,href:'',isMap:false,domain:''};
 const href=m[0].replace(/[)\]、。]+$/,'');
 const rest=raw.replace(m[0],'').replace(/^[\s\-–—:：|｜]+|[\s\-–—:：|｜]+$/g,'').trim();
 let name=rest,isMap=false,domain='';
 try{const u=new URL(href);domain=u.hostname.replace(/^www\./,'');
  isMap=/(^|\.)maps\.app\.goo\.gl$/i.test(u.hostname)||/(^|\.)goo\.gl$/i.test(u.hostname)&&/^\/maps/i.test(u.pathname)||/(^|\.)google\.[a-z.]+$/i.test(u.hostname)&&/^\/maps/i.test(u.pathname)||/^maps\.google\./i.test(u.hostname);
  if(!name){const seg=u.pathname.split('/').filter(Boolean);const i=seg.findIndex(x=>['place','search','dir'].includes(x.toLowerCase()));
   if(i>=0&&seg[i+1]&&!/^@/.test(seg[i+1]))name=decodeURIComponent(seg[i+1].replace(/\+/g,' ')).trim();
   if(!name)name=(u.searchParams.get('q')||u.searchParams.get('query')||u.searchParams.get('destination')||u.searchParams.get('daddr')||'').trim();
   if(!name&&isMap){const dm=href.match(/!1s([^!&]+)/);if(dm)try{name=decodeURIComponent(dm[1].replace(/\+/g,' ')).trim()}catch{}}
   if(!name&&!isMap){const last=seg[seg.length-1]||'';if(last&&!/^\d+$/.test(last)&&!/\.(html?|php|aspx?)$/i.test(last))try{name=decodeURIComponent(last).replace(/[-_]+/g,' ').trim()}catch{}}
   if(/^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(name)||/^(maps|place|search|dir)$/i.test(name))name='';}
 }catch{}
 return{name,href,isMap,domain};
}
function placeLabel(place){const i=placeInfo(place);return i.name||(i.href?(i.isMap?'マップ':i.domain||'リンク'):'')}
function placeHintHtml(place){const pi=placeInfo(place);if(!pi.href)return'';const label=pi.isMap?'マップ ↗':`${pi.domain||'リンク'} ↗`;return `→ ${pi.name?esc(pi.name)+'　':''}<a target="_blank" rel="noopener" href="${esc(pi.href)}">${esc(label)}</a>`}
function sourceHref(url){url=String(url||'').trim();if(!url)return'';return /^https?:\/\//i.test(url)?url:'https://'+url}
function detailRows(item){
 const online=item.method==='online',rows=[];
 for(const f of ITEM_FIELDS){
  if(!f.detail||(f.detail!=='both'&&f.detail!==(online?'online':'local')))continue;
  if(f.key==='quantity'&&itemQuantity(item)<=1)continue;
  let text='',href='',linkText='',mapHref='';
  if(f.key==='quantity')text=`${itemQuantity(item)}個`;
  else if(f.key==='saleStartAt')text=item.allDay&&item.saleStartAt?`${fmtDate(item.saleStartAt)}（終日）`:fmtDateTime(item.saleStartAt);
  else if(f.key==='purchaseAt')text=fmtDate(item.purchaseAt);
  else if(f.key==='deliveryAt')text=item.deliveryAt?fmtDate(item.deliveryAt):validDeliveryText(item.deliveryText)||'—';
  else if(f.key==='eventAt')text=fmtEventRange(item);
  else if(f.key==='reminderMinutes')text=reminderLabel(item.reminderMinutes);
  else if(f.key==='sourceUrl'){if(item.sourceUrl){href=sourceHref(item.sourceUrl);linkText=`${linkDomain(href)||'商品ページ'} ↗`}else text='—'}
  else if(f.key==='place'){const pi=placeInfo(item.place);
   if(!pi.name&&!pi.href)text='—';
   else if(pi.href&&pi.isMap){text=pi.name;mapHref=pi.href}
   else if(pi.href){href=pi.href;linkText=`${pi.name||pi.domain||'リンク'} ↗`}
   else{text=pi.name;mapHref=`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(pi.name)}`}}
  else text=isMissing(item,f.key)?'—':String(item[f.key]);
  rows.push({key:f.key,label:f.label,text,href,linkText,mapHref});
 }
 return rows;
}

const DEFAULT_FILTERS={status:['予定','配送待ち','購入済','到着済'],method:['現地','通販']};
const load=(k,f)=>{try{return JSON.parse(localStorage.getItem(k))??f}catch{return f}};
const save=(k,v)=>localStorage.setItem(k,JSON.stringify(v));
let items=(Array.isArray(load('gl-items',[]))?load('gl-items',[]):[]).map(normalizeItem);
let links=(Array.isArray(load('gl-links',[]))?load('gl-links',[]):[]).map(x=>normalizeLink(x));
let settings=Object.assign({firebaseConfig:'',vapidKey:'',geminiKey:'',geminiModel:'',geminiModelMode:'',geminiAutoBaseModel:'',geminiResolvedModel:'',geminiModelCheckedAt:0,appliedImportedResetId:'',notification:{enabled:false,sale:{y:0,mo:0,d:0,h:1,mi:0},delivery:{y:0,mo:0,d:1,h:0,mi:0},local:{y:0,mo:0,d:1,h:0,mi:0}},filters:structuredClone(DEFAULT_FILTERS),corrections:[],deviceId:uid()},load('gl-settings',{}));
let state={tab:'home',view:'main',month:new Date(new Date().getFullYear(),new Date().getMonth(),1),summaryMonth:new Date(new Date().getFullYear(),new Date().getMonth(),1),search:'',filter:{status:'すべて',method:'すべて',sort:'日付'},detailId:null,register:null,candidates:null,errors:[],duplicateChoices:{},worksExpanded:false,authUser:null,syncState:'この端末',linkFolder:'',linkEditId:null,linkDraftUrl:'',linkDraft:null,editBase:null,linkEditBase:null,registerDraft:null,pendingSyncRender:false,formDetailsOpen:false};
let fb=null,unsubscribe=null,unsubscribePending=null,unsubscribeLinks=null,unsubscribeSettings=null,pickedImage='',pickedImageFile=null;state.pending=[];
state.overlayOpen=false;state.replaceNextNav=false;
function navSnapshot(){return{tab:state.tab,view:state.view,detailId:state.view==='detail'?state.detailId:null,linkFolder:['linkFolder','linkEdit'].includes(state.view)?state.linkFolder:'',linkEditId:state.view==='linkEdit'?state.linkEditId:null,overlay:!!state.overlayOpen}}
const navKey=snap=>JSON.stringify(snap);
let navStack=[navSnapshot()],navIndex=0,navApplyingPop=false,navSuppressPop=0;
try{history.replaceState({glNav:0,snap:navStack[0]},'')}catch{}
function syncHistory(){
 if(navApplyingPop)return;
 const snap=navSnapshot(),k=navKey(snap);
 if(k===navKey(navStack[navIndex])){state.replaceNextNav=false;return}
 for(let i=navIndex-1;i>=0;i--){if(navKey(navStack[i])===k){const dist=navIndex-i;navIndex=i;state.replaceNextNav=false;navSuppressPop++;try{history.go(-dist)}catch{navSuppressPop--}return}}
 if(state.replaceNextNav){state.replaceNextNav=false;navStack[navIndex]=snap;try{history.replaceState({glNav:navIndex,snap},'')}catch{}return}
 navStack=navStack.slice(0,navIndex+1);navStack.push(snap);navIndex++;
 try{history.pushState({glNav:navIndex,snap},'')}catch{}
}
window.addEventListener('popstate',e=>{
 if(navSuppressPop>0){navSuppressPop--;return}
 const idx=e.state?.glNav,snap=e.state?.snap;
 if(idx==null||!snap)return;
 captureDrafts();
 navIndex=idx;
 state.tab=snap.tab;state.view=snap.view;state.detailId=snap.detailId;state.linkFolder=snap.linkFolder;state.linkEditId=snap.linkEditId;
 const overlayEl=$('#overlay');
 state.overlayOpen=!!snap.overlay&&!!overlayEl?.innerHTML;
 if(!state.overlayOpen&&overlayEl)overlayEl.innerHTML='';
 if(state.view==='main')state.editing=false;
 navApplyingPop=true;render();navApplyingPop=false;
 const cur=navSnapshot();
 if(navKey(cur)!==navKey(navStack[navIndex])){navStack[navIndex]=cur;try{history.replaceState({glNav:navIndex,snap:cur},'')}catch{}}
});
function persistSettings(){save('gl-settings',settings)}

const GEMINI_LATEST='__latest__';
const GEMINI_KNOWN_SUCCESSORS={'gemini-4-hydrogen':'gemini-helium'};
const GEMINI_MODEL_CHECK_MS=24*60*60*1000;
function geminiModelId(model){return String(model?.name||model||'').replace(/^models\//,'').trim()}
function geminiModelText(model){return [geminiModelId(model),model?.displayName||'',model?.description||'',model?.version||''].join(' ')}
function isEligibleGeminiModel(model){
 const id=geminiModelId(model).toLowerCase(),label=`${id} ${String(model?.displayName||'').toLowerCase()}`;
 const methods=model?.supportedGenerationMethods||model?.supportedActions||[];
 if(!id||!methods.includes('generateContent'))return false;
 if(/(preview|experimental|(^|[-_ ])exp($|[-_ ])|(^|[-_])live($|[-_])|imagen|image-generation|(^|[-_])image($|[-_])|audio|tts|speech|embedding|veo|lyria|robotics|computer-use|deep-research|aqa)/.test(label))return false;
 if(/(image|audio|speech|video) generation model|text-to-(image|speech)|embedding model/i.test(model?.description||''))return false;
 const outputs=model?.outputModalities||model?.supportedOutputModalities||[];
 if(outputs.length&&!outputs.some(x=>String(x).toUpperCase()==='TEXT'))return false;
 return true;
}
function isSameGeminiLineage(candidateId,currentId){
 const c=String(candidateId||'').toLowerCase(),cur=String(currentId||'').toLowerCase();
 if(!c||!cur||c===cur)return false;
 for(const family of ['carbon','neon','argon','titanium'])if(c.includes(family)&&!cur.includes(family))return false;
 if(cur.includes('flash-lite'))return c.includes('flash-lite');
 if(c.includes('flash-lite'))return false;
 if(c.includes('-pro')&&!cur.includes('-pro'))return false;
 if(cur.includes('hydrogen')||cur.includes('helium'))return !/(flash|carbon|neon|argon|titanium)/.test(c);
 const tokens=x=>new Set(x.split(/[^a-z]+/).filter(t=>t&&!['gemini','preview','experimental','latest','stable'].includes(t)));
 const a=tokens(c),b=tokens(cur);
 if([...a].some(t=>b.has(t)))return true;
 // 説明文で後継と明記された改名モデルは、上の別系統ガードを通れば許可する。
 return true;
}
function findGeminiSuccessor(models,currentId){
 const eligible=(models||[]).filter(isEligibleGeminiModel);
 const byId=new Map(eligible.map(m=>[geminiModelId(m),m]));
 const known=GEMINI_KNOWN_SUCCESSORS[currentId];
 if(known&&byId.has(known)&&isSameGeminiLineage(known,currentId))return known;
 const successorWords=/(succeeding|succeeds|successor|replaces|replacement for|後継|置き換え|置換)/i;
 const candidates=eligible.filter(m=>{
  const id=geminiModelId(m),text=geminiModelText(m);
  return id!==currentId&&isSameGeminiLineage(id,currentId)&&successorWords.test(text)&&text.toLowerCase().includes(String(currentId).toLowerCase());
 }).map(m=>geminiModelId(m)).sort((a,b)=>a.length-b.length||a.localeCompare(b));
 return candidates[0]||'';
}
function resolveGeminiSuccessor(models,baseModel,fallbackModel=''){
 const eligibleIds=new Set((models||[]).filter(isEligibleGeminiModel).map(geminiModelId));
 let current=baseModel||fallbackModel||'gemini-4-hydrogen';
 const visited=new Set();
 for(let i=0;i<12;i++){
  if(visited.has(current))break;
  visited.add(current);
  const next=findGeminiSuccessor(models,current);
  if(next){current=next;continue}
  if(fallbackModel&&fallbackModel!==current&&!visited.has(fallbackModel)){current=fallbackModel;continue}
  break;
 }
 if(eligibleIds.has(current))return current;
 if(fallbackModel&&eligibleIds.has(fallbackModel))return fallbackModel;
 return baseModel||fallbackModel||current;
}
function normalizeGeminiModelSettings(){
 if(settings.geminiModel===GEMINI_LATEST||settings.geminiModelMode==='auto'){
  settings.geminiModelMode='auto';settings.geminiModel=GEMINI_LATEST;
  settings.geminiAutoBaseModel=settings.geminiAutoBaseModel||settings.geminiResolvedModel||'gemini-4-hydrogen';
  settings.geminiResolvedModel=settings.geminiResolvedModel||settings.geminiAutoBaseModel;
 }else if(['gemini-4-hydrogen','gemini-helium'].includes(settings.geminiModel)&&!settings.geminiModelMode){
  settings.geminiModelMode='auto';settings.geminiAutoBaseModel=settings.geminiModel;
  settings.geminiResolvedModel=settings.geminiModel;settings.geminiModel=GEMINI_LATEST;settings.geminiModelCheckedAt=0;
 }else if(settings.geminiModel){
  settings.geminiModelMode='manual';settings.geminiResolvedModel=settings.geminiModel;
 }
}
normalizeGeminiModelSettings();
function effectiveGeminiModel(){
 if(settings.geminiModelMode==='auto')return settings.geminiResolvedModel||settings.geminiAutoBaseModel||'gemini-helium';
 return settings.geminiModel||'';
}
function geminiModelLabel(){
 const model=effectiveGeminiModel();
 if(settings.geminiModelMode==='auto')return `最新（自動）${model?`: ${model}`:''}`;
 return model||'未設定';
}
async function fetchGeminiModels(key=settings.geminiKey){
 const r=await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',{headers:{'x-goog-api-key':key}});
 if(!r.ok)throw new Error(`Gemini models ${r.status}`);
 const j=await r.json();
 return j.models||[];
}
function applyGeminiModelList(models,baseModel=settings.geminiAutoBaseModel,fallbackModel=settings.geminiResolvedModel){
 const resolved=resolveGeminiSuccessor(models,baseModel,fallbackModel);
 if(settings.geminiModelMode==='auto'){
  settings.geminiResolvedModel=resolved;settings.geminiModelCheckedAt=Date.now();persistSettings();
 }
 return resolved;
}
let geminiModelRefreshPromise=null;
async function refreshGeminiModel(force=false){
 if(!settings.geminiKey||settings.geminiModelMode!=='auto')return effectiveGeminiModel();
 if(!force&&settings.geminiModelCheckedAt&&Date.now()-settings.geminiModelCheckedAt<GEMINI_MODEL_CHECK_MS)return effectiveGeminiModel();
 if(geminiModelRefreshPromise)return geminiModelRefreshPromise;
 geminiModelRefreshPromise=(async()=>{
  try{
   const models=await fetchGeminiModels();
   const before=effectiveGeminiModel();
   const resolved=applyGeminiModelList(models);
   if(resolved!==before)requestSyncRender();
   return resolved;
  }catch(e){
   console.warn('Geminiモデル確認に失敗しました',e);
   settings.geminiModelCheckedAt=Date.now();persistSettings();
   return effectiveGeminiModel();
  }finally{geminiModelRefreshPromise=null}
 })();
 return geminiModelRefreshPromise;
}
function persistItems(){save('gl-items',items)}
function isMailDerivedItem(item){return !!String(item?.mailId||'').trim()}
function applyImportedResetMarker(backupId){
 if(!backupId||settings.appliedImportedResetId===backupId)return false;
 settings.appliedImportedResetId=backupId;
 items=items.filter(item=>!isMailDerivedItem(item));
 persistSettings();persistItems();requestSyncRender();
 return true;
}
function persistLinks(){save('gl-links',links)}
function toast(msg){const t=$('#toast');t.textContent=msg;t.classList.add('show');clearTimeout(t._h);t._h=setTimeout(()=>t.classList.remove('show'),2600)}
function statusClass(s){return s==='配送待ち'?'yellow':['購入済','到着済'].includes(s)?'pink':s==='予定'?'blue':'custom'}
function autoColor(s){if(/配送|発送|待ち|輸送/.test(s))return'yellow';if(/済|完了|到着|購入/.test(s))return'pink';if(/予定|未|販売/.test(s))return'blue';return'custom'}
function themeStyle(item){if(!item?.image)return 'background:linear-gradient(180deg,#f2f7fc,#dceaf6)';const c=item.themeColor||'#9fd0ff';return `background:linear-gradient(180deg,${c}55,${c})`}
function imageHtml(item,cls=''){return item?.image?`<img class="${cls}" src="${esc(item.image)}" alt="">`:`<div class="no-image ${cls}">画像なし</div>`}
function relevantDate(item){if(item.method!=='online')return item.eventAt||null;if(item.status==='到着済')return item.arrivalAt||item.deliveryAt||null;if(item.status==='配送待ち')return item.deliveryAt||item.saleStartAt||parseVague(item.deliveryText)?.start||null;return item.saleStartAt||item.deliveryAt||parseVague(item.deliveryText)?.start||null}
function nextEvent(item,now=new Date()){const ev=[];if(item.deletedAt)return null;
 if(item.method==='online'){if(['予定','配送待ち'].includes(item.status)&&item.saleStartAt)ev.push({label:'販売',at:item.saleStartAt,dateOnly:!!item.allDay});if(item.status!=='到着済'&&(item.deliveryAt||validDeliveryText(item.deliveryText)))ev.push({label:'到着',at:item.deliveryAt,dateOnly:true,text:validDeliveryText(item.deliveryText)});
  // 日付未補完でも未完了グッズをホームから消さない。勝手な日付は作らず「未定」として最後に並べる。
  if(!ev.length&&item.status==='配送待ち')ev.push({label:'到着',text:'配送予定未定'});
  if(!ev.length&&item.status==='予定')ev.push({label:'販売',text:'販売開始未定'});}
 else if(item.status==='予定'){if(item.eventAt)ev.push({label:'購入',at:item.eventAt,dateOnly:!!item.allDay});else ev.push({label:'購入',text:'日時未定'});}
 const future=ev.filter(e=>!e.at||new Date(e.at)>=new Date(now.getFullYear(),now.getMonth(),now.getDate())).sort((a,b)=>new Date(a.at||'2999')-new Date(b.at||'2999'));if(future.length)return future[0];if(item.method==='online'&&item.status==='配送待ち')return{label:'到着',text:'配送予定未定'};if(item.method==='online'&&item.status==='予定')return{label:'販売',text:'販売開始未定'};if(item.method!=='online'&&item.status==='予定')return{label:'購入',text:'日時未定'};return null}
function fmtEventAt(e){return e.dateOnly?fmtDate(e.at):fmtDateTime(e.at)}
function unresolved(){return items.filter(i=>!i.deletedAt&&!['購入済','到着済'].includes(i.status)).map(i=>({item:i,ev:nextEvent(i)})).filter(x=>x.ev).sort((a,b)=>new Date(a.ev.at||'2999')-new Date(b.ev.at||'2999'))}
function scheduleCard(x){const i=x.item,e=x.ev;return `<button class="schedule-card" data-detail="${i.id}" data-longpress="home"><span class="thumb" style="${themeStyle(i)}">${imageHtml(i)}</span><span style="min-width:0"><h3>${esc(i.name||'名称未入力')}</h3><p>${esc(e.at?fmtEventAt(e)+'　'+(e.label==='販売'?'販売開始':e.label==='到着'?'到着予定':e.label==='購入'?'予定':e.label):(/未定$/.test(e.text||'')?e.text:(e.text||'')+'　'+(e.label==='販売'?'販売開始':e.label==='到着'?'到着予定':e.label==='購入'?'予定':e.label)))}</p><p>${esc(i.method==='local'?placeLabel(i.place)+(placeInfo(i.place).href?' ↗':''):i.work||'')}</p></span><span class="price">${priceLabel(i)}</span></button>`}
function nav(){return `<nav class="bottom-nav">${[['home','ホーム'],['goods','グッズ'],['summary','集計']].map(([k,l])=>`<button data-tab="${k}" class="${state.tab===k&&state.view==='main'?'active':''}">${l}</button>`).join('')}<button class="nav-settings" data-settings>設定</button></nav>${['home','goods'].includes(state.tab)&&state.view==='main'?'<button class="fab" data-register aria-label="登録">＋</button>':''}`}
function topbar(title,back=false,right=''){return `<header class="topbar">${back?'<button class="icon-btn" data-back aria-label="戻る">‹</button>':''}<h1>${esc(title)}</h1><span class="spacer"></span>${right}</header>`}
function parseVague(text){if(!text)return null;const m=String(text).match(/(\d{4})年(\d{1,2})月(上旬|中旬|下旬)?/);if(!m)return null;const y=+m[1],mo=+m[2]-1,part=m[3];const ranges={'上旬':[1,10],'中旬':[11,20],'下旬':[21,new Date(y,mo+1,0).getDate()]};const r=ranges[part]||[1,new Date(y,mo+1,0).getDate()];return{start:new Date(y,mo,r[0]),end:new Date(y,mo,r[1])}}
function parseVagueBand(text){const m=String(text||'').match(/(\d{4})年(\d{1,2})月(上旬|中旬|下旬)/);if(!m)return null;const y=+m[1],mo=+m[2]-1;const ranges={'上旬':[1,10],'中旬':[11,20],'下旬':[21,new Date(y,mo+1,0).getDate()]};const r=ranges[m[3]];return{start:new Date(y,mo,r[0]),end:new Date(y,mo,r[1])}}
function calendarEvents(){const labels={},bands={};const add=(d,label,item)=>{const k=dateKey(d);(labels[k]??=[]).push({label,item})};
 for(const i of items.filter(x=>!x.deletedAt)){if(i.method==='local'&&i.eventAt)add(i.eventAt,`現${i.name||'名称未入力'}`,i);
  if(i.method==='online'){if(['予定','配送待ち'].includes(i.status)&&i.saleStartAt)add(i.saleStartAt,`販${i.name||'名称未入力'}`,i);if(i.purchaseAt)add(i.purchaseAt,`購${i.name||'名称未入力'}`,i);if(i.status==='到着済'&&i.arrivalAt)add(i.arrivalAt,`到${i.name||'名称未入力'}`,i);else if(i.deliveryAt)add(i.deliveryAt,`到${i.name||'名称未入力'}`,i);else{const v=parseVagueBand(validDeliveryText(i.deliveryText));if(v){for(let d=new Date(v.start);d<=v.end;d.setDate(d.getDate()+1))bands[dateKey(d)]=i.status==='配送待ち'?'yellow':'blue'}}}}
 return{labels,bands}}

function linkDomain(url){try{return new URL(url).hostname.replace(/^www\./,'')}catch{return''}}
function normalizeLinkUrl(url){url=String(url||'').trim();if(url&&!/^https?:\/\//i.test(url))url='https://'+url;return url}
function linkAccountFromUrl(url){try{const u=new URL(url);if(/(^|\.)(x|twitter)\.com$/i.test(u.hostname)){const seg=u.pathname.split('/').filter(Boolean)[0];if(seg&&!['home','search','explore','notifications','messages','i'].includes(seg))return '@'+seg}}catch{}return''}
function linkMeta(link){return [link.account,link.kind,link.domain||linkDomain(link.url)].filter(Boolean).join('　')}
function linkPreviewHtml(link,cls=''){const tone=['','pink','yellow'][[...String(link.folder||link.title||'')].reduce((a,c)=>a+c.charCodeAt(0),0)%3];return link?.previewImage?`<span class="link-preview ${cls}"><img src="${esc(link.previewImage)}" alt=""></span>`:`<span class="link-preview ${tone} ${cls}">${esc(link?.domain||linkDomain(link?.url)||'リンク')}</span>`}
function knownLinkFolders(){const works=[...new Set(items.filter(i=>!i.deletedAt).map(i=>String(i.work||'').trim()).filter(Boolean))];const fromLinks=[...new Set(links.filter(l=>!l.deletedAt).map(l=>l.folder||'イベント・ショップ'))];return [...new Set([...fromLinks,...works,'合同誌','創作','イベント・ショップ'])]}
function linkFolders(){const map={};for(const l of links.filter(x=>!x.deletedAt)){(map[l.folder||'イベント・ショップ']??=[]).push(l)}
 for(const f of knownLinkFolders())map[f]??=[];
 return Object.entries(map).map(([name,arr])=>({name,links:arr.sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt)),latest:arr.slice().sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt))[0]})).filter(f=>f.links.length||items.some(i=>!i.deletedAt&&i.work===f.name)).sort((a,b)=>new Date(b.latest?.createdAt||0)-new Date(a.latest?.createdAt||0)||a.name.localeCompare(b.name,'ja'))}
function renderLinksSection(){queueLinkPreviewBackfill();const folders=linkFolders();return `<section class="links-section"><div class="links-head"><div class="section-title">リンク</div><button class="text-btn" data-link-add>＋ 追加</button></div>
 ${folders.length?`<div class="link-folders">${folders.map(f=>`<button class="link-folder" data-link-folder="${esc(f.name)}">${linkPreviewHtml(f.latest||{folder:f.name})}<span class="link-main"><h3>${esc(f.name)}</h3></span><span class="link-count">${f.links.length}件</span><span class="link-chevron">›</span></button>`).join('')}</div>`:'<div class="empty">リンクはありません<br>＋で追加</div>'}</section>`}
function renderLinkFolder(){queueLinkPreviewBackfill();const folder=state.linkFolder||'イベント・ショップ';const arr=links.filter(l=>!l.deletedAt&&(l.folder||'イベント・ショップ')===folder).sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
 return `<div class="shell">${topbar(folder,true,`<button class="text-btn" data-link-add>＋ 追加</button>`)}
 <div class="link-paste"><input id="linkPaste" placeholder="リンクを貼り付け" value="${esc(state.linkDraftUrl||'')}"></div>
 ${arr.length?`<div class="link-list">${arr.map(l=>`<div class="link-row" data-link-longpress="${l.id}">${linkPreviewHtml(l)}<a class="link-main" href="${esc(l.url)}" target="_blank" rel="noopener" style="text-decoration:none;color:inherit"><h3>${esc(l.title||l.domain||'リンク')}</h3><p>${esc(linkMeta(l))}${l.memo?'　'+esc(l.memo):''}</p></a><span class="link-actions"><button data-link-edit="${l.id}">編集</button><button class="danger" data-link-delete="${l.id}">削除</button></span><span class="link-open">↗</span></div>`).join('')}</div>`:'<div class="empty">リンクはありません<br>＋で追加</div>'}</div>${nav()}`}
function blankLink(){return{id:uid(),url:state.linkDraftUrl||'',title:'',folder:state.linkFolder||'',account:'',kind:'',memo:'',domain:'',previewImage:'',previewStatus:'pending',previewManual:false,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),deletedAt:''}}
function readLinkDraft(){const d=state.linkDraft;if(!d)return d;const g=id=>document.getElementById(id)?.value;if(g('link-url')!==undefined){d.url=g('link-url');d.title=g('link-title').trim();d.folder=g('link-folder').trim();d.account=g('link-account').trim();d.kind=g('link-kind');d.memo=g('link-memo').trim()}return d}
function renderLinkEdit(){if(!state.linkDraft){const existing=links.find(x=>x.id===state.linkEditId);state.linkDraft=structuredClone(existing||blankLink());if(state.linkEditBase===null||state.linkEditBase===undefined)state.linkEditBase=existing?structuredClone(existing):null}const l=state.linkDraft;const folders=knownLinkFolders();
 return `<div class="shell"><div class="form-wrap">${topbar(state.linkEditId?'リンク編集':'リンク追加',true)}
 <div class="form-image">${linkPreviewHtml(l)}</div>
 <div class="field"><label>URL</label><input id="link-url" inputmode="url" value="${esc(l.url)}" placeholder="https://"></div>
 <div class="field"><label>タイトル</label><input id="link-title" value="${esc(l.title)}" placeholder="未入力でも可"></div>
 <div class="field"><label>フォルダ</label><input id="link-folder" list="linkFolders" value="${esc(l.folder)}" placeholder="作品名"><datalist id="linkFolders">${folders.map(f=>`<option value="${esc(f)}">`).join('')}</datalist></div>
 <div class="field"><label>アカウント</label><input id="link-account" value="${esc(l.account)}" placeholder="@example"></div>
 <div class="field"><label>種別</label><select id="link-kind">${['','ブックマーク','いいね','RT','商品','その他'].map(k=>`<option value="${k}" ${k===l.kind?'selected':''}>${k||'未選択'}</option>`).join('')}</select></div>
 <div class="field"><label>${fieldLabel('memo')}</label><textarea id="link-memo" style="min-height:80px">${esc(l.memo)}</textarea></div>
 <div class="field"><label>画像を編集</label><div class="button-row"><button type="button" class="secondary" data-link-pick-image>ファイルから選ぶ</button>${l.previewImage?'<button type="button" class="secondary danger" data-link-image-delete>削除</button>':''}</div><div class="button-row"><input id="linkImageUrlInput" placeholder="画像URL" value="${l.previewImage&&!l.previewImage.startsWith('data:')?esc(l.previewImage):''}"><button type="button" class="secondary" data-link-image-url-apply>反映</button></div></div>
 ${!l.previewImage&&!l.previewManual&&l.previewStatus==='pending'?'<p class="muted small">プレビュー未取得</p>':''}
 <button class="primary" data-link-save>保存する</button></div></div>`}
function xStatusParts(url){try{const u=new URL(String(url||'').trim());if(!/(^|\.)(x|twitter|fxtwitter|vxtwitter|fixupx|fixvx)\.com$/i.test(u.hostname))return null;const m=u.pathname.match(/\/(?:status|statuses)\/(\d+)/)||u.pathname.match(/^\/i\/web\/status\/(\d+)/);if(!m)return null;const user=(u.pathname.match(/^\/([^/]+)\/status\//)||[])[1]||'';return{user:user==='i'?'':user,id:m[1]}}catch{const m=String(url||'').match(/(?:x|twitter)\.com\/(?:[^/\s]+\/)?status\/(\d+)/i);return m?{user:'',id:m[1]}:null}}
function xMediaImage(t){if(!t||typeof t!=='object')return'';
 const pools=[t.mediaURLs,t.media?.photos,t.media?.all,t.media_extended,t.mediaDetails,t.extended_entities?.media,t.entities?.media];
 for(const pool of pools){if(!Array.isArray(pool))continue;for(const m of pool){const u=typeof m==='string'?m:(m?.url||m?.media_url_https||m?.media_url||m?.thumbnail_url||m?.preview_image_url||'');if(u&&/pbs\.twimg\.com|video\.twimg\.com/.test(u)&&!/\.mp4($|\?)/.test(u))return u;if(u&&m?.type==='photo')return u}}
 return t.card?.image?.url||t.card?.image||t.quote?.media?.photos?.[0]?.url||t.quoted_status?.media?.photos?.[0]?.url||''}
async function fetchXPreview(link){const parts=xStatusParts(link.url);if(!parts)return{title:'',image:''};
 // /i/status/ 形式などユーザー名が取れない・iの場合は /status/<id> 形式を使う。
 const paths=[`/status/${parts.id}`];if(parts.user)paths.push(`/${encodeURIComponent(parts.user)}/status/${parts.id}`);
 let title='';
 for(const base of['https://api.fxtwitter.com','https://api.vxtwitter.com']){for(const path of paths){try{const r=await fetch(base+path);if(!r.ok)continue;const j=await r.json();const t=j.tweet||j;
  const image=xMediaImage(t);
  title=title||String(t.text||'').replace(/https:\/\/t\.co\/\S+/g,'').trim().slice(0,90);
  if(image)return{title,image};
  // 画像なしで止めず、別の経路も試す（fxで本文だけ取れて画像が取れない場合がある）。
 }catch{}}}
 return{title,image:''}}
async function fetchLinkPreview(link){link.domain=linkDomain(link.url);link.account=link.account||linkAccountFromUrl(link.url);
 try{let title='',image='';
  if(xStatusParts(link.url)){const x=await fetchXPreview(link);title=x.title;image=x.image;
   if(!title){try{const r=await fetch('https://publish.twitter.com/oembed?url='+encodeURIComponent(link.url));if(r.ok){const j=await r.json();const doc=new DOMParser().parseFromString(j.html||'','text/html');title=doc.body.textContent.trim().slice(0,90)}}catch{}}}
  if(!image&&!xStatusParts(link.url)){try{const r=await fetch(link.url,{mode:'cors'});if(r.ok){const html=await r.text();const doc=new DOMParser().parseFromString(html,'text/html');title=title||doc.querySelector('meta[property="og:title"]')?.content||doc.title||'';image=doc.querySelector('meta[property="og:image"]')?.content||doc.querySelector('meta[name="twitter:image"]')?.content||'';if(image)image=new URL(image,link.url).href}}catch{}}
  if(title&&(!link.title||/pic\.twitter\.com/.test(link.title)))link.title=title.trim();
  if(image&&!link.previewManual)link.previewImage=image;
  link.previewStatus=link.previewManual?'manual':link.previewImage?'done':'pending';
 }catch{link.previewStatus=link.previewManual?'manual':'pending'}
 if(!link.title)link.title=[link.account,link.kind,link.domain].filter(Boolean).join(' ')||'リンク';
 return link}
const linkPreviewRetried=new Map();
function queueLinkPreviewBackfill(){const now=Date.now();
 // セッション1回で諦めず、60秒あけて再表示時に再試行する。
 const targets=links.filter(l=>!l.deletedAt&&!l.previewImage&&!l.previewManual&&(now-(linkPreviewRetried.get(l.id)||0)>60000)).slice(0,5);if(!targets.length)return;
 targets.forEach(l=>linkPreviewRetried.set(l.id,now));
 (async()=>{let changed=false;for(const l of targets){const base=structuredClone(l);const before=l.previewImage+'|'+l.title;await fetchLinkPreview(l);if(l.previewImage+'|'+l.title!==before){changed=true;await saveLink(l,{base})}}if(changed)requestSyncRender()})()}
const LINK_FIELDS=['url','title','folder','account','kind','memo','domain','previewImage','previewStatus','previewManual','deletedAt'];
function normalizeLink(raw={}){const iso=v=>v?.toDate?v.toDate().toISOString():v||'';const url=raw.url||'';return{id:raw.id||uid(),url,title:raw.title||'',folder:raw.folder||'イベント・ショップ',account:raw.account||'',kind:raw.kind||'',memo:raw.memo||'',domain:raw.domain||linkDomain(url),previewImage:raw.previewImage||'',previewStatus:raw.previewStatus||'pending',previewManual:!!raw.previewManual,createdAt:iso(raw.createdAt)||new Date().toISOString(),updatedAt:iso(raw.updatedAt)||new Date().toISOString(),deletedAt:iso(raw.deletedAt)}}
function diffLinkKeys(base,link){const a=normalizeLink(base),b=normalizeLink(link);return LINK_FIELDS.filter(k=>!valuesEqual(a[k],b[k]))}
/* リンクも部分更新: 変更項目だけを最新データへ重ねて送る（古い画面で補完済みプレビュー等を消さない）。 */
async function saveLink(link,opts={}){
 const prev=links.find(x=>x.id===link.id);
 const base=opts.base?normalizeLink(opts.base):(prev&&prev!==link?normalizeLink(prev):null);
 const next=normalizeLink(link);
 const changed=(!prev||opts.full)?null:(base?diffLinkKeys(base,next):[]);
 const merged=prev?normalizeLink(prev):next;
 if(prev&&changed)for(const k of changed)merged[k]=next[k];
 if(!prev)Object.assign(merged,next);
 merged.id=next.id;merged.createdAt=prev?.createdAt||next.createdAt;merged.updatedAt=new Date().toISOString();
 const idx=links.findIndex(x=>x.id===merged.id);if(idx>=0)links[idx]=merged;else links.push(merged);
 persistLinks();
 if(changed===null||changed.length)await cloudSaveLink(merged,changed);
 return merged;
}
async function cloudSaveLink(link,keys=null){
 if(!fb||!state.authUser)return;
 const payload={updatedAt:new Date()};
 for(const k of LINK_FIELDS){if(keys&&!keys.includes(k))continue;payload[k]=k==='previewManual'?!!link[k]:k==='deletedAt'?(link.deletedAt?new Date(link.deletedAt):null):(link[k]||'')}
 if(!keys)payload.createdAt=new Date(link.createdAt);
 try{await fb.setDoc(fb.doc(fb.db,'users',state.authUser.uid,'links',link.id),payload,{merge:true});state.syncState='同期済み'}catch(e){state.syncState='同期待ち';console.warn(e)}
}
function fromCloudLink(id,d){return normalizeLink({id,...d})}
function mergeCloudLink(local,cloud){
 if(!local)return{item:cloud,pushKeys:[]};
 if(String(local.updatedAt)>String(cloud.updatedAt)){const pushKeys=diffLinkKeys(cloud,local);return{item:local,pushKeys}}
 return{item:cloud,pushKeys:[]};
}
function renderHome(){const un=unresolved(),next=un[0];const mk=monthKey(state.month);const monthUn=un.filter(x=>(!x.ev.at||monthKey(x.ev.at)===mk)&&x.item.id!==next?.item.id);const completed=items.filter(i=>!i.deletedAt&&['購入済','到着済'].includes(i.status)&&monthKey(relevantDate(i))===mk).map(i=>({item:i,ev:{label:i.status,at:relevantDate(i)}}));
 const y=state.month.getFullYear(),m=state.month.getMonth(),first=new Date(y,m,1),start=new Date(y,m,1-first.getDay()),{labels,bands}=calendarEvents();let cells='';
 const cellCount=Math.ceil((first.getDay()+new Date(y,m+1,0).getDate())/7)*7;for(let n=0;n<cellCount;n++){const d=new Date(start);d.setDate(start.getDate()+n);const k=dateKey(d),ev=labels[k]||[];cells+=`<button class="day ${d.getMonth()!==m?'other':''} ${k===dateKey(new Date())?'today':''}" data-day="${k}"><span class="day-num">${d.getDate()}</span>${ev.slice(0,3).map(e=>`<span class="day-label ${statusClass(e.item.status)}">${esc(e.label)}</span>`).join('')}${ev.length>3?'<span class="cal-more">⋮</span>':''}${bands[k]?`<span class="cal-band ${bands[k]}"></span>`:''}</button>`}
 return `<div class="shell">${topbar('ホーム','',`<button class="text-btn top-settings" data-settings>設定</button>`)}<div class="home-grid"><section>
 <div class="section-title">次の予定</div>${next?scheduleCard(next):'<div class="empty"><strong>予定はありません</strong>＋で追加</div>'}
 <div class="calendar-head"><h2>${y}年${m+1}月</h2><div class="month-nav"><button data-month="-1">‹</button><button data-month="1">›</button></div></div>
 <div class="calendar" id="calendar">${['日','月','火','水','木','金','土'].map((d,i)=>`<div class="weekday ${i===0?'sun':''}">${d}</div>`).join('')}${cells}</div></section>
 <section class="home-side"><div class="section-title">今後の予定</div><div id="upcoming">${monthUn.length?monthUn.map(scheduleCard).join(''):'<div class="empty">この月の予定はありません</div>'}${completed.length?`<div class="section-title">完了</div>${completed.map(scheduleCard).join('')}`:''}</div></section></div>${renderLinksSection()}</div>${nav()}`}
function validDeliveryText(t){t=String(t||'').trim();return t&&!/(周|星期)/.test(t)&&(/^(\d{4}年)?\d{1,2}月(\d{1,2}日|上旬|中旬|下旬|中|末)?(頃|ごろ)?$/.test(t)||/^\d{4}年内(頃|ごろ)?$/.test(t)||/^\d{4}\/\d{1,2}(\/\d{1,2})?$/.test(t))?t:''}
function groupLabel(item){if(item.method==='online'&&item.status==='配送待ち'){if(item.deliveryAt)return`${fmtDate(item.deliveryAt)}　到着予定`;const dt=validDeliveryText(item.deliveryText);if(dt)return`${dt}　到着予定`;return'配送予定未定'}const d=relevantDate(item);const base=d?fmtDate(d):'日付未定';if(item.method==='local'&&item.place&&d)return`${base}　${placeLabel(item.place)}`;return base}
function renderGoods(){let list=items.filter(i=>!i.deletedAt);const q=state.search.trim().toLowerCase();if(q)list=list.filter(i=>searchText(i).includes(q));
 if(state.filter.status!=='すべて')list=list.filter(i=>i.status===state.filter.status);if(state.filter.method!=='すべて')list=list.filter(i=>i.method===(state.filter.method==='通販'?'online':'local'));
 list.sort((a,b)=>state.filter.sort==='金額'?itemTotalValue(b)-itemTotalValue(a):state.filter.sort==='登録順'?new Date(b.createdAt)-new Date(a.createdAt):new Date(relevantDate(b)||0)-new Date(relevantDate(a)||0));
 const groups={};for(const i of list)(groups[groupLabel(i)]??=[]).push(i);
 return `<div class="shell">${topbar('グッズ','',`<button class="text-btn top-settings" data-settings>設定</button>`)}
 <div class="searchbar"><span aria-hidden="true">⌕</span><input id="search" placeholder="商品名・作品名・店名" value="${esc(state.search)}"><button class="filter-btn" data-filter aria-label="フィルター"><svg class="filter-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5"/></svg></button></div>
 ${list.length?Object.entries(groups).map(([g,arr])=>`<div class="group-head"><h2>${esc(g)}</h2><span>${yen(arr.reduce((s,i)=>s+itemTotalValue(i),0))}</span></div><div class="goods-grid">${arr.map(i=>`<button class="goods-card" data-detail="${i.id}" data-longpress="goods"><span class="goods-image" style="${themeStyle(i)}">${imageHtml(i)}</span><span class="goods-text"><h3>${esc(i.name||'名称未入力')}</h3><p>${esc(i.work||'—')}</p><span class="goods-bottom"><span class="muted">${priceLabel(i)}</span><span class="pill ${statusClass(i.status)}">${esc(i.status)}</span></span></span></button>`).join('')}</div>`).join(''):'<div class="empty" style="margin-top:24px"><strong>グッズはありません</strong>＋で追加</div>'}</div>${nav()}`}
function summaryBucket(i){const currentMonth=monthKey(new Date());if(i.method==='local'){return{type:i.status==='購入済'?'purchased':'planned',month:i.eventAt?monthKey(i.eventAt):currentMonth}}
 if(i.status==='到着済')return{type:'purchased',month:monthKey(i.arrivalAt||i.deliveryAt||i.updatedAt||i.createdAt)};
 const v=parseVague(i.deliveryText);return{type:'planned',month:i.deliveryAt?monthKey(i.deliveryAt):v?monthKey(v.start):i.saleStartAt?monthKey(i.saleStartAt):currentMonth}}
function monthTotals(mk){let planned=0,purchased=0;for(const i of items.filter(x=>!x.deletedAt)){const b=summaryBucket(i);if(b.month===mk){if(b.type==='planned')planned+=itemTotalValue(i);else purchased+=itemTotalValue(i)}}return{planned,purchased}}
function niceStep(max){const raw=max/4||1000,pow=10**Math.floor(Math.log10(raw));for(const n of[1,2,2.5,5,10])if(raw<=n*pow)return n*pow;return 10*pow}
function renderSummary(){const base=state.summaryMonth,mk=monthKey(base),tot=monthTotals(mk);const months=[...Array(6)].map((_,idx)=>{const d=new Date(base.getFullYear(),base.getMonth()-5+idx,1);return{d,label:`${d.getMonth()+1}月`,value:monthTotals(monthKey(d)).purchased,current:idx===5}});
 const step=niceStep(Math.max(...months.map(x=>x.value),1000)),max=step*4;const works={};for(const i of items.filter(x=>!x.deletedAt)){const b=summaryBucket(i);if(b.month===mk&&b.type==='purchased')works[i.work||'作品未入力']=(works[i.work||'作品未入力']||0)+itemTotalValue(i)}
 const sorted=Object.entries(works).sort((a,b)=>b[1]-a[1]);const shown=state.worksExpanded?sorted:sorted.slice(0,3);const other=sorted.slice(3).reduce((s,x)=>s+x[1],0);
 const latestImage=work=>items.filter(i=>!i.deletedAt&&(i.work||'作品未入力')===work&&i.image).sort((a,b)=>new Date(relevantDate(b))-new Date(relevantDate(a)))[0]?.image;
 return `<div class="shell">${topbar('集計','',`<button class="text-btn top-settings" data-settings>設定</button>`)}<div class="summary-month"><h2>${base.getFullYear()}年${base.getMonth()+1}月</h2><div class="month-nav"><button data-summary-month="-1">‹</button><button data-summary-month="1">›</button></div></div>
 <div class="totals"><div class="total planned"><span>予定額</span><strong>${yen(tot.planned)}</strong></div><div class="total purchased"><span>購入額</span><strong>${yen(tot.purchased)}</strong></div></div>
 <div class="section-title">月別</div><div class="graph-wrap"><div class="graph">${[0,1,2,3,4].map(n=>`<div class="gridline" style="bottom:${72+n*54}px"><span>${yen(step*n)}</span></div>`).join('')}<div class="bars">${months.map(x=>`<div class="bar-slot"><div class="bar ${x.current?'current':''}" style="height:${x.value?Math.max(3,x.value/max*216):0}px"></div><span class="bar-amount">${yen(x.value)}</span><span class="bar-month">${x.label}</span></div>`).join('')}</div></div></div>
 <div class="section-title">作品別</div>${shown.length?shown.map(([w,v])=>{const img=latestImage(w);return `<div class="work-row">${img?`<span class="bg" style="background-image:url('${esc(img)}')"></span><span class="veil"></span>`:''}<span>${esc(w)}</span><strong>${yen(v)}</strong></div>`}).join(''):'<div class="empty">購入額はありません</div>'}
 ${sorted.length>3&&!state.worksExpanded?`<button class="work-row other-btn" data-works-expand><span>その他…</span><strong>${yen(other)}</strong></button>`:''}</div>${nav()}`}
function renderDetail(){const i=items.find(x=>x.id===state.detailId);if(!i)return renderGoods();const online=i.method==='online';
 const rows=detailRows(i);
 return `<div class="shell"><div class="detail-wrap">${topbar('詳細',true,`<button class="text-btn" data-edit="${i.id}">編集</button>`)}
 <div class="detail-image" style="${themeStyle(i)}">${imageHtml(i)}</div>
 <div class="detail-head"><div><h2>${esc(i.name||'名称未入力')}</h2><div class="muted">${esc(i.work||'—')}</div></div><div class="price">${priceLabel(i,true)}</div></div>
 <span class="pill ${statusClass(i.status)}">${esc(i.status)}</span>
 <dl class="detail-rows">${rows.map(r=>`<div class="detail-row"><dt>${esc(r.label)}</dt><dd>${r.href?`<a class="detail-link" target="_blank" rel="noopener" href="${esc(r.href)}">${esc(r.linkText)}</a>`:esc(r.text)}${r.mapHref?`<a class="map-link" target="_blank" rel="noopener" href="${esc(r.mapHref)}">マップ ↗</a>`:''}</dd></div>`).join('')}</dl>
 ${i.status==='予定'&&!online?`<button class="primary" data-complete="${i.id}">購入済にする</button>`:''}
 ${online&&i.status==='配送待ち'?`<button class="primary" data-complete="${i.id}">到着済にする</button>`:''}
 ${online&&i.status==='予定'?`<button class="primary" data-bought="${i.id}">購入済にする</button>`:''}
 </div></div>`}
function renderRegister(){const draft=state.registerDraft||{};return `<div class="shell"><div class="form-wrap compact-form">${topbar('登録',true)}
 <div class="field source-box"><textarea id="sourceText" placeholder="リンクや文章を貼り付け">${esc(draft.source||'')}</textarea><button type="button" class="image-pick" data-pick-image>画像</button></div>
 <div id="pickedPreview">${pickedImage?`<div class="picked-image"><img src="${pickedImage}" alt=""></div>`:''}</div>
 <div class="field"><input id="targetName" placeholder=" " aria-label="商品名（任意）" value="${esc(draft.target||'')}"><label>商品名（任意）</label></div>
 <button class="primary" data-extract>読み取る</button></div></div>`}
function itemForm(i,prefix='f'){const online=i.method==='online';const statuses=[...new Set([...settings.filters.status,i.status].filter(Boolean))];
 const row=(label,inner,cls='')=>`<div class="cal-row ${cls}"><span class="cal-label">${label}</span><div class="cal-value">${inner}</div></div>`;
 const inp=(key,value,attrs='')=>`<input name="${prefix}-${key}" value="${esc(value)}" aria-label="${fieldLabel(key)}" ${attrs}>`;
 const ph=(key,value,placeholder,attrs='')=>`<div class="cal-row cal-ph"><input name="${prefix}-${key}" value="${esc(value)}" placeholder="${placeholder}" aria-label="${placeholder}" ${attrs}></div>`;
 const when=(key,label,type,value)=>row(label,`<input type="${type}" name="${prefix}-${key}" value="${value}" aria-label="${label}">`);
 const sel=(key,label,options)=>row(label,`<span class="cal-select"><select name="${prefix}-${key}" aria-label="${label}">${options}</select></span>`);
 const placeRow=`<div class="cal-row cal-ph place-wrap"><input name="${prefix}-place" value="${esc(i.place)}" placeholder="場所" aria-label="場所"><div class="place-hint" data-place-hint>${placeHintHtml(i.place)}</div></div>`;
 return `<div class="cal-group">
 <div class="cal-title"><div class="cal-image" style="${themeStyle(i)}">${imageHtml(i)}</div><div class="cal-title-fields">
 <input name="${prefix}-name" value="${esc(i.name)}" placeholder="商品名" aria-label="商品名" class="cal-name${isMissing(i,'name')?' warn':''}">
 <input name="${prefix}-work" value="${esc(i.work)}" placeholder="作品" aria-label="作品" class="cal-work">
 <div class="cal-title-price${isMissing(i,'price')?' warn':''}"><label class="cal-num cal-num-price">${inp('price',i.price,'inputmode="numeric" pattern="[0-9]*" enterkeyhint="done" onfocus="this.select()" class="cal-price" placeholder="値段"')}<span class="cal-unit">円</span></label><label class="cal-num"><span class="cal-sublabel">個数</span>${inp('quantity',itemQuantity(i),'inputmode="numeric" pattern="[0-9]*" enterkeyhint="done" onfocus="this.select()" class="cal-qty"')}</label></div>
 </div></div>
 ${row('購入方法',`<div class="segmented cal-segmented"><button type="button" data-method="local" class="${!online?'active':''}">現地</button><button type="button" data-method="online" class="${online?'active':''}">通販</button></div>`)}
 ${sel('status',fieldLabel('status'),statuses.map(s=>`<option ${s===i.status?'selected':''}>${esc(s)}</option>`).join(''))}
 ${row('終日',`<button type="button" class="cal-switch-btn" data-allday-toggle aria-label="終日"><span class="switch ${i.allDay?'on':''}"></span></button>`)}
 ${online?`${when('saleStartAt',fieldLabel('saleStartAt'),i.allDay?'date':'datetime-local',i.allDay?(i.saleStartAt?dateKey(i.saleStartAt):''):toLocalInput(i.saleStartAt))}${when('purchaseAt',fieldLabel('purchaseAt'),'date',i.purchaseAt?dateKey(i.purchaseAt):'')}
 ${when('deliveryAt',fieldLabel('deliveryAt'),'date',i.deliveryAt?dateKey(i.deliveryAt):'')}`
 :`${when('eventAt','開始',i.allDay?'date':'datetime-local',i.allDay?(i.eventAt?dateKey(i.eventAt):''):toLocalInput(i.eventAt))}${when('eventEndAt','終了',i.allDay?'date':'datetime-local',i.allDay?(i.eventEndAt?dateKey(i.eventEndAt):''):toLocalInput(i.eventEndAt))}`}
 ${online?'':placeRow}
 ${online?row('配送時期',inp('deliveryText',i.deliveryText,'placeholder="2026年12月25日"')):''}
 ${online?placeRow:''}
 ${ph('shop',i.shop||'','店名')}
 ${ph('orderNumber',i.orderNumber||'','注文番号')}
 ${(()=>{const custom=!isPresetReminder(i.reminderMinutes);const[num,unit]=reminderCustomParts(custom?i.reminderMinutes:45);const cur=i.reminderMinutes==null?'':Number(i.reminderMinutes)<0?'none':custom?'custom':String(i.reminderMinutes);return row(fieldLabel('reminderMinutes'),`<span class="cal-select"><select name="${prefix}-reminderMinutes" data-reminder-select aria-label="${fieldLabel('reminderMinutes')}">${REMINDER_OPTIONS.map(([v,l])=>`<option value="${v}" ${cur===v?'selected':''}>${l}</option>`).join('')}<option value="custom" ${cur==='custom'?'selected':''}>自由に選ぶ</option></select></span><span class="cal-reminder-custom" data-reminder-custom ${custom?'':'hidden'}><input name="${prefix}-reminderCustomValue" type="number" min="0" inputmode="numeric" value="${num}" aria-label="リマインドの数値"><span class="cal-select"><select name="${prefix}-reminderCustomUnit" aria-label="リマインドの単位">${REMINDER_UNITS.slice().reverse().map(([u,l])=>`<option value="${u}" ${unit===u?'selected':''}>${l}</option>`).join('')}</select></span><span class="cal-unit">前</span></span>`)})()}
 ${ph('sourceUrl',i.sourceUrl||'','商品ページURL','inputmode="url"')}
 <div class="cal-row cal-memo"><textarea name="${prefix}-memo" placeholder="メモ" aria-label="メモ">${esc(i.memo)}</textarea></div>
 ${row('画像',`<button type="button" class="secondary cal-btn" data-pick-image>画像を選ぶ</button>${i.image?'<button type="button" class="secondary danger cal-btn" data-image-delete>削除</button>':''}<input id="imageUrlInput" placeholder="画像URL" aria-label="画像URL" class="cal-imgurl" value="${i.image&&!i.image.startsWith('data:')?esc(i.image):''}"><button type="button" class="secondary cal-btn" data-image-url-apply>反映</button>`)}
 </div>`}
function readForm(i,prefix='f'){
 const out=normalizeItem(i);
 const parseWhen=v=>!v?'':v.includes('T')?fromLocalInput(v):new Date(v+'T00:00:00').toISOString();
 for(const f of ITEM_FIELDS){
  if(!f.form)continue;
  const el=document.querySelector(`[name="${prefix}-${f.key}"]`);
  if(!el)continue; // 購入方法で表示されていない日付項目は既存値を保持する
  const v=el.value;
  if(f.type==='datetime')out[f.key]=f.dateOnly?(v?new Date(v+'T00:00:00').toISOString():''):parseWhen(v);
  else if(f.type==='reminder'){if(v==='custom'){const numEl=document.querySelector(`[name="${prefix}-reminderCustomValue"]`),unitEl=document.querySelector(`[name="${prefix}-reminderCustomUnit"]`);const num=Math.max(0,Number(numEl?.value)||0),unit=Number(unitEl?.value)||1;out[f.key]=num*unit}else out[f.key]=v===''||v==null?null:v==='none'?-1:Number(v)}
  else out[f.key]=coerceValue(f,v);
 }
 if(out.eventAt&&out.eventEndAt&&new Date(out.eventEndAt)<new Date(out.eventAt))out.eventEndAt=out.eventAt;
 if(pickedImage)out.image=pickedImage;
 out.updatedAt=new Date().toISOString();
 return out;
}
function duplicateOf(c){return items.find(i=>!i.deletedAt&&i.id!==c.id&&nameCompatible(i,c)&&((c.mailId&&i.mailId===c.mailId)||(c.orderNumber&&i.orderNumber===c.orderNumber)||(c.sourceUrl&&i.sourceUrl===c.sourceUrl)||(c.price!==''&&+i.price===+c.price&&dateKey(relevantDate(i)||'')===dateKey(relevantDate(c)||''))))}
function renderConfirm(){const arr=state.candidates||[];if(arr.length!==1){return `<div class="shell"><div class="form-wrap">${topbar('登録内容',true)}
 <h2>${arr.length}件見つかりました</h2><p class="muted">登録するもの</p>
 ${state.errors.length?`<div class="warning"><h3>⚠ 一部読み取れませんでした</h3><ul>${state.errors.map(e=>`<li>${esc(e)}</li>`).join('')}</ul></div>`:''}
 ${arr.map((i,idx)=>{const dup=duplicateOf(i);return `<label class="check-row"><input type="checkbox" data-candidate="${idx}" checked>${i.image?`<img src="${esc(i.image)}" alt="">`:'<span class="mini">画像なし</span>'}<span><h3>${esc(i.name||'名称未入力')}</h3><p>${esc(i.work||'')}　${priceLabel(i)}</p></span></label>
 ${dup?`<div class="warning"><h3>⚠ 確認</h3><p>${esc(i.name||'この商品')}は登録済みです</p><div class="button-row"><button class="secondary" data-dup-choice="${idx}:update">既存を更新</button><button class="secondary" data-dup-choice="${idx}:separate">別に登録</button></div><p class="small">${state.duplicateChoices[idx]==='update'?'既存を更新します':state.duplicateChoices[idx]==='separate'?'別に登録します':'どちらか選択'}</p></div>`:''}`}).join('')}
 <button class="primary" data-save-candidates>登録する</button></div></div>`}
 const i=arr[0],dup=duplicateOf(i);return `<div class="shell"><div class="form-wrap">${topbar(state.editing?'編集':'登録',true)}
 ${state.errors.length?`<div class="warning"><h3>⚠ 一部読み取れませんでした</h3><ul>${state.errors.map(e=>`<li>${esc(e)}</li>`).join('')}</ul></div>`:''}
 ${dup&&!state.editing?`<div class="warning"><h3>⚠ 確認</h3><p>${esc(i.name||'この商品')}は登録済みです</p><div class="button-row"><button class="secondary" data-dup-choice="0:update">既存を更新</button><button class="secondary" data-dup-choice="0:separate">別に登録</button></div></div>`:''}
 <form id="itemForm" class="cal-form">${itemForm(i)}</form>
 ${state.errors.length?`<div class="button-row"><button type="button" class="secondary" data-pick-image>画像を編集</button><button type="button" class="secondary" data-back-register>文章を貼り直す</button></div>`:''}
 <button class="primary" data-save-candidates>${state.editing?'保存する':state.errors.length?'そのまま登録':'登録する'}</button></div></div>`}
function renderFilter(){const group=(label,key,opts)=>`<div class="section-title">${label}</div><div class="chips">${opts.map(o=>`<button class="chip ${state.filter[key]===o?'active':''}" data-filter-set="${key}:${esc(o)}">${esc(o)}</button>`).join('')}</div>`;
 return `<div class="shell"><div class="form-wrap">${topbar('フィルター',true,`<button class="text-btn" data-filter-edit>編集</button>`)}
 ${group('状態','status',['すべて',...settings.filters.status])}${group('購入方法','method',['すべて',...settings.filters.method])}${group('並べ替え','sort',['日付','登録順','金額'])}
 <button class="primary" data-back>完了</button></div></div>`}
function settingsRow(label,value,action){return `<button class="settings-row" data-setting="${action}">${label}<span>${esc(value)}</span><span class="chev">›</span></button>`}
function renderSettings(){return `<div class="shell"><div class="settings-wrap">${topbar('設定',true)}
 ${settingsRow('アカウント',state.authUser?state.authUser.email||'ログイン中':'未ログイン','account')}
 ${settingsRow('Gmail連携','Apps Script','gmail')}
 ${settingsRow('過去メール','未到着のみ','gmail')}
 ${settingsRow('通知',settings.notification.enabled?'オン':'オフ','notification')}
 ${settingsRow('フィルター編集','','filter')}
 ${settingsRow('AI',geminiModelLabel(),'ai')}
 ${settingsRow('ゴミ箱',String(items.filter(i=>i.deletedAt).length),'trash')}
 ${settingsRow('データを書き出す','','export')}
 ${settingsRow('データを読み込む','','import')}
 ${state.authUser?`<button class="settings-row" data-logout>ログアウト</button>`:''}
 <p class="muted small">同期：${esc(state.syncState)}</p></div></div>`}
function leadInputs(key,label){const v=settings.notification[key];return `<div class="field"><label>${label}</label><div class="lead-grid">${[['y','年'],['mo','月'],['d','日'],['h','時'],['mi','分']].map(([k,l])=>`<label>${l}<input type="number" min="0" data-lead="${key}:${k}" value="${v[k]||0}"></label>`).join('')}</div></div>`}
function renderNotification(){const perm='Notification' in window?Notification.permission:'unsupported';return `<div class="shell"><div class="settings-wrap">${topbar('通知',true)}
 <div class="note"><h3>通知先</h3><p>このスマホ</p></div>
 <button class="settings-row" data-notification-toggle>通知<span>${settings.notification.enabled?'オン':'オフ'}</span><span class="switch ${settings.notification.enabled?'on':''}"></span></button>
 ${leadInputs('sale','販売開始')}${leadInputs('delivery','配送予定')}${leadInputs('local','現地の予定')}
 <div class="field"><label>通知時刻</label><div class="note" style="margin:0"><p>年 / 月 / 日 / 時 / 分<br>通知するタイミング</p></div></div>
 ${perm==='denied'?`<div class="warning"><h3>許可されていない場合</h3><p>Android設定から許可してください</p></div>`:''}
 <button class="primary" data-save-notification>保存する</button></div></div>`}
function renderAI(){return `<div class="shell"><div class="settings-wrap">${topbar('AI',true)}
 <div class="field"><label>Gemini APIキー</label><input id="geminiKey" type="password" value="${esc(settings.geminiKey)}" autocomplete="off"></div>
 <div class="field"><label>モデル</label><select id="geminiModel"><option value="${GEMINI_LATEST}" ${settings.geminiModelMode==='auto'?'selected':''}>${esc(geminiModelLabel().startsWith('最新')?geminiModelLabel():'最新（自動）')}</option><option value="" ${!settings.geminiModel?'selected':''}>未選択</option>${settings.geminiModelMode==='manual'&&settings.geminiModel?`<option selected>${esc(settings.geminiModel)}</option>`:''}</select></div>
 <button class="secondary" data-load-models>モデルを読み込む</button>
 <button class="primary" data-save-ai>保存する</button>
 <p class="muted small">APIキーはこの端末だけに保存します。</p></div></div>`}
function renderAccount(){return `<div class="shell"><div class="settings-wrap">${topbar('アカウント',true)}
 <div class="note"><h3>${state.authUser?'ログイン中':'未ログイン'}</h3><p>${esc(state.authUser?.email||'Firebase設定後、Googleでログインできます')}</p></div>
 <div class="field"><label>Firebase設定</label><textarea id="firebaseConfig" class="codebox" placeholder='{"apiKey":"...","authDomain":"...","projectId":"...","appId":"...","messagingSenderId":"..."}'>${esc(settings.firebaseConfig)}</textarea></div>
 <div class="field"><label>Web Push証明書キー</label><input id="vapidKey" value="${esc(settings.vapidKey)}"></div>
 <button class="secondary" data-save-firebase>保存する</button>
 <button class="primary" data-login>Googleでログイン</button></div></div>`}
function renderGmail(){return `<div class="shell"><div class="settings-wrap">${topbar('Gmail連携',true)}
 <div class="note"><h3>Apps Script</h3><p>5分おきに注文・発送・到着メールを確認します。</p></div>
 <div class="note"><h3>過去メール</h3><p>未到着のみ</p></div>
 <p class="muted">初期設定は、同梱の手順書に沿ってApps Scriptへコードを貼り、許可と鍵の登録を行います。</p>${state.pending?.length?`<div class="section-title">確認</div>${state.pending.map(p=>p.type==='generic-name'?`<div class="warning"><h3>⚠ 確認</h3><p>${esc(p.message||'商品名が特定できません')}（${esc(p.candidate?.name||'商品名不明')}）</p><div class="button-row"><button class="secondary" data-pending="${p.id}:dismiss">閉じる</button></div></div>`:`<div class="warning"><h3>⚠ 確認</h3><p>${esc(p.candidate?.name||'この商品')}は登録済みです</p><div class="button-row"><button class="secondary" data-pending="${p.id}:update">既存を更新</button><button class="secondary" data-pending="${p.id}:separate">別に登録</button></div></div>`).join('')}`:''}</div></div>`}
function renderFilterEdit(){const list=(key,label)=>`<div class="section-title">${label}</div>${settings.filters[key].map((v,idx)=>`<div class="check-row"><span class="pill ${autoColor(v)}">${esc(v)}</span><span style="flex:1"></span><button class="text-btn danger" data-filter-delete="${key}:${idx}">削除</button></div>`).join('')}
 <div class="field"><label>追加</label><input id="add-${key}" placeholder="分類名"></div><button class="secondary" data-filter-add="${key}">追加する</button>`;
 return `<div class="shell"><div class="settings-wrap">${topbar('フィルター編集',true)}${list('status','状態')}${list('method','購入方法')}<button class="primary" data-back>完了</button></div></div>`}
function renderTrash(){const arr=items.filter(i=>i.deletedAt);return `<div class="shell"><div class="settings-wrap">${topbar('ゴミ箱',true)}
 ${arr.length?arr.map(i=>`<div class="check-row">${i.image?`<img src="${esc(i.image)}" alt="">`:'<span class="mini">画像なし</span>'}<span style="flex:1"><h3>${esc(i.name||'名称未入力')}</h3><p>${esc(i.work||'')}</p></span><button class="secondary" data-restore="${i.id}">復元</button></div>`).join(''):'<div class="empty">ゴミ箱は空です</div>'}</div></div>`}
const EDITING_VIEWS=new Set(['register','confirm','linkEdit','notification','ai','account','filterEdit']);
function isEditingView(){
 if(EDITING_VIEWS.has(state.view))return true;
 const a=document.activeElement;
 return !!(a&&['INPUT','TEXTAREA','SELECT'].includes(a.tagName)&&a.type!=='checkbox'&&a.closest?.('#app'));
}
/* 同期由来の再描画は編集中に保留し、入力・スクロールを消さない。
   データ自体は取り込み済みで、編集画面を離れたときの通常描画で反映される。 */
function requestSyncRender(){
 if(isEditingView()){state.pendingSyncRender=true;return false}
 const y=window.scrollY||0;render();if(y)window.scrollTo(0,y);return true;
}
function captureDrafts(){
 try{
  if(state.view==='confirm'&&state.candidates?.length===1&&document.querySelector('[name="f-name"]'))state.candidates[0]=readForm(state.candidates[0]);
  else if(state.view==='linkEdit')readLinkDraft();
  else if(state.view==='register'&&$('#sourceText'))state.registerDraft={source:$('#sourceText').value,target:$('#targetName')?.value.trim()||''};
 }catch{}
}
function render(){let html='';if(state.view==='detail')html=renderDetail();else if(state.view==='register')html=renderRegister();else if(state.view==='confirm')html=renderConfirm();else if(state.view==='filter')html=renderFilter();else if(state.view==='settings')html=renderSettings();else if(state.view==='notification')html=renderNotification();else if(state.view==='ai')html=renderAI();else if(state.view==='account')html=renderAccount();else if(state.view==='gmail')html=renderGmail();else if(state.view==='filterEdit')html=renderFilterEdit();else if(state.view==='trash')html=renderTrash();else if(state.view==='linkFolder')html=renderLinkFolder();else if(state.view==='linkEdit')html=renderLinkEdit();else html=state.tab==='goods'?renderGoods():state.tab==='summary'?renderSummary():renderHome();
 syncHistory();$('#app').innerHTML=html;bind();if(!EDITING_VIEWS.has(state.view))state.pendingSyncRender=false;const s=$('#search');if(s&&state.search){s.focus();s.setSelectionRange(s.value.length,s.value.length)}}
/* 保存は部分更新: 編集開始時点（base）との差分だけを、最新の手元データへ重ねて送る。
   補完で後から埋まった項目を、古い画面の空欄で上書きしない。
   ユーザーが意図的に消した項目は差分に入るので、その項目だけ消える。
   manual:true のとき差分項目を manualFields（項目→編集時刻）として記録する。
   新規登録では初期値と異なる項目だけを手動扱いにし、空欄の補完を妨げない。 */
async function saveItem(item,opts={}){
 const prev=items.find(i=>i.id===item.id);
 const base=opts.base?normalizeItem(opts.base):(prev&&prev!==item?normalizeItem(prev):null);
 const next=normalizeItem(item);
 const full=!prev||opts.full;
 const changed=full?ITEM_FIELDS.filter(f=>f.cloud&&!DIFF_EXCLUDE.has(f.key)).map(f=>f.key)
   :opts.changedKeys?[...opts.changedKeys]
   :base?diffItemKeys(base,next):[];
 const merged=prev?normalizeItem(prev):next;
 if(prev)for(const k of changed)if(FIELD_BY_KEY[k]){
  if(!opts.manual&&k in normalizeManualFields(prev.manualFields))continue;
  if(!opts.manual&&k==='status'){if((STATUS_RANK[next[k]]??0)>(STATUS_RANK[merged[k]]??0))merged[k]=next[k];continue}
  if(!opts.manual&&!isEmptyValue(FIELD_BY_KEY[k],merged[k])&&!(opts.allowOverwriteKeys||[]).includes(k))continue;
  merged[k]=next[k];
 }
 merged.id=next.id;merged.createdAt=prev?.createdAt||next.createdAt;
 merged.updatedAt=new Date().toISOString();
 merged.manualFields=mergeManualFields(prev?.manualFields,next.manualFields);
 let marked=[];
 if(opts.manual){
  const blank=blankItem();
  marked=prev?changed:changed.filter(k=>!valuesEqual(next[k],blank[k]));
  if(opts.manualKeys)marked=[...new Set([...marked,...opts.manualKeys.filter(k=>FIELD_BY_KEY[k])])];
  for(const k of marked)merged.manualFields[k]=merged.updatedAt;
 }
 const idx=items.findIndex(i=>i.id===merged.id);if(idx>=0)items[idx]=merged;else items.push(merged);
 persistItems();
 if(full||changed.length||marked.length)await cloudSave(merged,full?null:changed);
 return merged;
}
async function cloudSave(item,keys=null){
 if(!fb||!state.authUser)return;
 try{await fb.setDoc(fb.doc(fb.db,'users',state.authUser.uid,'goods',item.id),toCloud(item,keys),{merge:true});state.syncState='同期済み'}
 catch(e){state.syncState='同期待ち';console.warn(e)}
}
/* keys 指定時はその項目だけ（+manualFields・updatedAt）。null は全項目（新規・読み込み復元）。 */
function toCloud(item,keys=null){
 const i=normalizeItem(item),out={updatedAt:new Date()};
 for(const f of ITEM_FIELDS){
  if(!f.cloud||f.key==='updatedAt')continue;
  if(keys&&f.key!=='manualFields'&&!keys.includes(f.key))continue;
  if(keys&&f.key==='createdAt')continue;
  const v=i[f.key];
  if(f.type==='image'){out[f.cloud]=v&&!v.startsWith('data:')?v:'';out[f.cloudData]=v&&v.startsWith('data:')?v:''}
  else if(f.type==='status')out[f.cloud]=STATUS_TO_CLOUD[v]||v;
  else if(f.type==='datetime')out[f.cloud]=v?new Date(v):null;
  else if(f.type==='manual')out[f.cloud]={...v};
  else out[f.cloud]=v;
 }
 if(!keys&&!out.createdAt)out.createdAt=new Date();
 return out;
}
function fromCloud(id,d={}){
 const raw={id};
 for(const f of ITEM_FIELDS){
  if(!f.cloud)continue;
  if(f.type==='image')raw[f.key]=d[f.cloudData]||d[f.cloud]||'';
  else if(f.type==='status')raw[f.key]=STATUS_FROM_CLOUD[d[f.cloud]]||d[f.cloud]||'';
  else raw[f.key]=d[f.cloud];
 }
 return normalizeItem(raw);
}
function parseFirebaseConfig(text){if(!text)return null;try{return JSON.parse(text)}catch{}const out={};const re=/(apiKey|authDomain|projectId|storageBucket|messagingSenderId|appId|measurementId)\s*:\s*["']([^"']+)["']/g;let m;while((m=re.exec(text)))out[m[1]]=m[2];return out.apiKey&&out.projectId?out:null}
async function initFirebase(){if(!settings.firebaseConfig)return;let config=parseFirebaseConfig(settings.firebaseConfig);if(!config){state.syncState='Firebase設定エラー';return}settings.firebaseConfig=JSON.stringify(config);persistSettings()
 try{const V='12.6.0';const appMod=await import(`https://www.gstatic.com/firebasejs/${V}/firebase-app.js`);const authMod=await import(`https://www.gstatic.com/firebasejs/${V}/firebase-auth.js`);const fsMod=await import(`https://www.gstatic.com/firebasejs/${V}/firebase-firestore.js`);
 const app=appMod.initializeApp(config);let db;try{db=fsMod.initializeFirestore(app,{localCache:fsMod.persistentLocalCache({tabManager:fsMod.persistentMultipleTabManager()})})}catch{db=fsMod.getFirestore(app)}
 fb={app,auth:authMod.getAuth(app),db,...authMod,...fsMod};state.syncState='ログイン待ち';
 fb.onAuthStateChanged(fb.auth,user=>{state.authUser=user;if(unsubscribe)unsubscribe();if(unsubscribePending)unsubscribePending();if(unsubscribeLinks)unsubscribeLinks();if(unsubscribeSettings)unsubscribeSettings();if(user){state.syncState='同期中';
  unsubscribe=fb.onSnapshot(fb.collection(fb.db,'users',user.uid,'goods'),snap=>{
   const cloud=snap.docs.map(d=>fromCloud(d.id,d.data()));
   const localById=new Map(items.map(x=>[x.id,x]));
   const pushes=[],merged=cloud.map(c=>{const r=mergeCloudItem(localById.get(c.id),c);if(r.pushKeys.length)pushes.push(r);return r.item});
   let localOnly=items.filter(x=>!cloud.some(c=>c.id===x.id));
   if(settings.appliedImportedResetId)localOnly=localOnly.filter(x=>!isMailDerivedItem(x));
   items=[...merged,...localOnly];
   localOnly.filter(x=>!isMailDerivedItem(x)).forEach(x=>cloudSave(x));
   // 手元の新しい手動値をクラウドへ押し戻して収束させる（値が同じ場合はmanualFieldsのみ）
   pushes.forEach(r=>cloudSave(r.item,r.pushKeys.filter(k=>k!=='manualFields')));
   persistItems();state.syncState='同期済み';requestSyncRender();
  },e=>{state.syncState='同期エラー';console.warn(e)});
  unsubscribePending=fb.onSnapshot(fb.collection(fb.db,'users',user.uid,'pendingConfirmations'),snap=>{state.pending=snap.docs.map(d=>({id:d.id,...d.data()})).filter(x=>x.status==='pending');if(state.view==='gmail')requestSyncRender()},()=>{});
  unsubscribeLinks=fb.onSnapshot(fb.collection(fb.db,'users',user.uid,'links'),snap=>{
   const cloud=snap.docs.map(d=>fromCloudLink(d.id,d.data()));
   const localById=new Map(links.map(x=>[x.id,x]));
   const pushes=[],merged=cloud.map(c=>{const r=mergeCloudLink(localById.get(c.id),c);if(r.pushKeys.length)pushes.push(r);return r.item});
   const localOnly=links.filter(x=>!cloud.some(c=>c.id===x.id));
   links=[...merged,...localOnly];
   localOnly.forEach(x=>cloudSaveLink(x));
   pushes.forEach(r=>cloudSaveLink(r.item,r.pushKeys));
   persistLinks();requestSyncRender();
  },e=>console.warn(e));
  unsubscribeSettings=fb.onSnapshot(fb.doc(fb.db,'users',user.uid,'settings','app'),snap=>{const d=snap.data();if(d?.importedGoodsResetBackupId)applyImportedResetMarker(d.importedGoodsResetBackupId);if(d?.notificationLead){const conv=v=>({y:v.years||0,mo:v.months||0,d:v.days||0,h:v.hours||0,mi:v.minutes||0});settings.notification.sale=conv(d.notificationLead.saleStart||{});settings.notification.delivery=conv(d.notificationLead.delivery||{});settings.notification.local=conv(d.notificationLead.local||{});persistSettings();requestSyncRender()}},()=>{});
  saveNotificationSettings(false);
 }else state.syncState='ログイン待ち';
 requestSyncRender()});
 }catch(e){state.syncState='Firebase接続エラー';console.warn(e)}}
async function saveNotificationSettings(show=true){persistSettings();if(fb&&state.authUser){const lead=v=>({years:+v.y||0,months:+v.mo||0,days:+v.d||0,hours:+v.h||0,minutes:+v.mi||0});try{await fb.setDoc(fb.doc(fb.db,'users',state.authUser.uid,'settings','app'),{notificationsEnabled:!!settings.notification.enabled,notificationLead:{saleStart:lead(settings.notification.sale),delivery:lead(settings.notification.delivery),local:lead(settings.notification.local)}},{merge:true})}catch(e){console.warn(e)}}if(show)toast('保存しました')}
async function enableNotifications(){const isPhone=/Android|iPhone|iPad/i.test(navigator.userAgent)||matchMedia('(display-mode: standalone)').matches;if(!isPhone){toast('通知はスマホだけです');return}if(!('Notification' in window)){toast('通知に対応していません');return}const perm=await Notification.requestPermission();if(perm!=='granted'){toast('通知が許可されていません');render();return}
 settings.notification.enabled=true;persistSettings();
 if(fb&&state.authUser&&settings.vapidKey){try{const msgMod=await import('https://www.gstatic.com/firebasejs/12.6.0/firebase-messaging.js');const messaging=msgMod.getMessaging(fb.app);const reg=await navigator.serviceWorker.register('sw.js?v=86&config='+encodeURIComponent(settings.firebaseConfig),{updateViaCache:'none'});const token=await msgMod.getToken(messaging,{vapidKey:settings.vapidKey,serviceWorkerRegistration:reg});
 await fb.setDoc(fb.doc(fb.db,'users',state.authUser.uid,'devices',settings.deviceId),{fcmToken:token,platform:'smartphone',notificationsEnabled:true,updatedAt:new Date()},{merge:true});toast('通知をオンにしました')}catch(e){console.warn(e);toast('通知登録に失敗しました')}}
 else toast('通知をオンにしました');await saveNotificationSettings(false);render()}
function compressImage(file){return new Promise((resolve,reject)=>{const img=new Image(),url=URL.createObjectURL(file);img.onload=()=>{const max=900,scale=Math.min(1,max/Math.max(img.width,img.height));const c=document.createElement('canvas');c.width=Math.round(img.width*scale);c.height=Math.round(img.height*scale);c.getContext('2d').drawImage(img,0,0,c.width,c.height);URL.revokeObjectURL(url);resolve(c.toDataURL('image/jpeg',.82))};img.onerror=reject;img.src=url})}
function themeFromImage(data){return new Promise(resolve=>{if(!data)return resolve('#9fd0ff');const img=new Image();img.onload=()=>{const c=document.createElement('canvas');c.width=c.height=40;const x=c.getContext('2d');x.drawImage(img,0,0,40,40);let best=null,score=-1;const d=x.getImageData(0,0,40,40).data;for(let i=0;i<d.length;i+=16){const r=d[i],g=d[i+1],b=d[i+2],mx=Math.max(r,g,b),mn=Math.min(r,g,b),s=mx-mn;if(s>score&&mx>70&&mx<245){score=s;best=[r,g,b]}}resolve(best?'#'+best.map(v=>v.toString(16).padStart(2,'0')).join(''):'#9fd0ff')};img.onerror=()=>resolve('#9fd0ff');img.src=data})}
async function geminiExtract(source,target){const errors=[];if(!settings.geminiKey||!effectiveGeminiModel()){errors.push('AIが未設定です');return{items:[normalizeItem({...blankItem(),name:target||'',image:pickedImage,sourceUrl:(source.match(/https?:\/\/\S+/)||[''])[0]})],errors}}
 const prompt=`Goods Logの登録用に、入力からグッズを抽出してください。JSONだけを返してください。\n形式: {"items":[{"name":"","work":"","price":null,"quantity":1,"shop":"","method":"online|local","status":"予定|配送待ち|購入済|到着済","eventAt":"","place":"","saleStartAt":"","purchaseAt":"","deliveryAt":"","deliveryText":"","memo":"","sourceUrl":"","orderNumber":"","imageUrl":""}],"errors":[]}\n規則: 分からない項目は空欄。曖昧な配送時期（上旬・中旬・下旬・月中・月末・年内・年月だけ）は記録しない。deliveryAtもdeliveryTextも空欄にする。発売日は販売開始と同じ扱いでsaleStartAtに入れる。deliveryAt/deliveryTextにはお届け予定・到着予定・配達予定・配送日として具体的な届く日が書かれている場合だけ入れる。発送予定日だけは入れない。月末日などへ変換しない。販売開始も具体的な日時が書かれている場合だけ入れる。複数商品はitemsを分ける。合同誌・複数作品をまとめたものはworkを「合同誌」、創作は「創作」とする。値段は円の数値（1個あたり）。個数はquantity、店名はshop。日時はISO 8601。商品名指定: ${target||'なし'}\n修正履歴: ${JSON.stringify(settings.corrections.slice(-20))}\n入力:\n${source}`;
 const parts=[{text:prompt}];if(pickedImage){const [meta,data]=pickedImage.split(',');parts.push({inlineData:{mimeType:meta.match(/:(.*?);/)[1],data}})}
 const body={contents:[{parts}],generationConfig:{responseMimeType:'application/json'}};if(/https?:\/\//.test(source))body.tools=[{urlContext:{}}];
 const call=async b=>{const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(effectiveGeminiModel())}:generateContent`,{method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':settings.geminiKey},body:JSON.stringify(b)});if(!r.ok)throw new Error(await r.text());return r.json()};
 let json;try{json=await call(body)}catch(e){if(body.tools){delete body.tools;try{json=await call(body);errors.push('リンクを直接読めませんでした')}catch{errors.push('読み取りに失敗しました')}}else errors.push('読み取りに失敗しました')}
 if(!json)return{items:[{...blankItem(),name:target||'',image:pickedImage}],errors};
 const text=json.candidates?.[0]?.content?.parts?.map(p=>p.text||'').join('')||'{}';let parsed;try{parsed=JSON.parse(text.replace(/^```json|```$/g,''))}catch{parsed={items:[],errors:['読み取り結果を解釈できませんでした']}}
 const vagueDelivery=t=>/(上旬|中旬|下旬)/.test(t||'')||/^\d{4}年内/.test(t||'')||/^(\d{4}年)?\d{1,2}月(中|末)(頃|ごろ)?$/.test(String(t||'').trim())||/^\d{4}年\d{1,2}月(頃|ごろ)?$/.test(String(t||'').trim())||/^\d{4}\/\d{1,2}$/.test(String(t||'').trim());const snsUrl=u=>{try{return /(^|\.)(instagram\.com|x\.com|twitter\.com|threads\.(net|com)|facebook\.com|youtube\.com|youtu\.be|tiktok\.com|pixiv\.net)$/i.test(new URL(u).hostname)}catch{return false}};const badImage=u=>/(logo|icon|banner|mascot|no[-_]?image|noimage|now[-_ ]?printing|coming[-_]?soon|placeholder|dummy[-_]?(image|img)|default[-_]?(image|img|ogp))/i.test(String(u||''));const releaseFromSource=(()=>{const m=String(source||'').match(/(?:発売日|発売予定日|リリース日)[^。\n]{0,40}?(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/)||String(source||'').match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日[^。\n]{0,20}?(?:発売|リリース)/);return m?`${m[1]}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`:''})();const arr=(parsed.items?.length?parsed.items:[{}]).map(x=>normalizeItem({...blankItem(),...x,sourceUrl:snsUrl(x.sourceUrl)?'':(x.sourceUrl||''),saleStartAt:x.saleStartAt||((parsed.items?.length||1)===1?releaseFromSource:''),deliveryText:vagueDelivery(x.deliveryText)?'':(x.deliveryText||''),image:pickedImage||(badImage(x.imageUrl||x.image)?'':(x.imageUrl||x.image||'')),themeColor:'#9fd0ff'}));
 for(const i of arr){if(i.image?.startsWith('data:'))i.themeColor=await themeFromImage(i.image);for(const k of missingFields(i,['name','price','image']))errors.push(`${fieldLabel(k)}が分かりません`)}
 return{items:arr,errors:[...new Set([...errors,...(parsed.errors||[])])]}}
function showPreview(item){state.overlayOpen=true;syncHistory();const e=nextEvent(item);$('#overlay').innerHTML=`<div class="overlay-backdrop" data-close-overlay><div class="preview-card" onclick="event.stopPropagation()"><h2>${esc(item.name||'名称未入力')}</h2><div class="preview-price">${priceLabel(item,true)}</div><div class="preview-body">${imageHtml(item,'mini')}<dl class="preview-info">${e?`<dt>${esc(e.label)}</dt><dd>${esc(e.at?fmtEventAt(e):e.text||'')}</dd>`:''}${item.method==='local'&&item.place?`<dt>場所</dt><dd>${esc(placeLabel(item.place))}${placeInfo(item.place).href?` <a class="map-link" target="_blank" rel="noopener" href="${esc(placeInfo(item.place).href)}">${placeInfo(item.place).isMap?'マップ ↗':'リンク ↗'}</a>`:''}</dd>`:''}<dt>メモ</dt><dd>${esc(item.memo||'—')}</dd></dl></div><button class="primary" data-preview-detail="${item.id}">詳細</button></div></div>`;
 $('[data-close-overlay]').onclick=()=>{$('#overlay').innerHTML='';state.overlayOpen=false;syncHistory()};$('[data-preview-detail]').onclick=()=>{$('#overlay').innerHTML='';state.overlayOpen=false;state.replaceNextNav=true;state.detailId=item.id;state.view='detail';render()}}
function showSheet(item){state.overlayOpen=true;syncHistory();$('#overlay').innerHTML=`<div class="sheet-backdrop"><div class="sheet"><button data-sheet-edit>編集</button><button class="danger" data-sheet-delete>削除</button><button class="cancel" data-sheet-cancel>キャンセル</button></div></div>`;
 $('[data-sheet-cancel]').onclick=()=>{$('#overlay').innerHTML='';state.overlayOpen=false;syncHistory()};$('[data-sheet-edit]').onclick=()=>{$('#overlay').innerHTML='';state.overlayOpen=false;state.replaceNextNav=true;startEdit(item)};$('[data-sheet-delete]').onclick=async()=>{$('#overlay').innerHTML='';state.overlayOpen=false;syncHistory();const base=structuredClone(item);const next={...item,deletedAt:new Date().toISOString()};await saveItem(next,{base,manual:true});toast('ゴミ箱へ移動しました');render()}}
function showLinkSheet(link){state.overlayOpen=true;syncHistory();$('#overlay').innerHTML=`<div class="sheet-backdrop"><div class="sheet"><button data-link-sheet-edit>編集</button><button class="danger" data-link-sheet-delete>削除</button><button class="cancel" data-link-sheet-cancel>キャンセル</button></div></div>`;
 $('[data-link-sheet-cancel]').onclick=()=>{$('#overlay').innerHTML='';state.overlayOpen=false;syncHistory()};$('[data-link-sheet-edit]').onclick=()=>{$('#overlay').innerHTML='';state.overlayOpen=false;state.replaceNextNav=true;state.linkEditId=link.id;state.linkDraft=null;state.linkEditBase=structuredClone(link);state.view='linkEdit';render()};$('[data-link-sheet-delete]').onclick=async()=>{$('#overlay').innerHTML='';state.overlayOpen=false;syncHistory();const base=structuredClone(link);await saveLink({...link,deletedAt:new Date().toISOString()},{base});toast('削除しました');render()}}
function startEdit(item){if(!item)return;const base=normalizeItem(item);state.editBase=structuredClone(base);state.candidates=[structuredClone(base)];state.originalCandidates=null;state.errors=[];state.duplicateChoices={};state.editing=true;state.formDetailsOpen=false;state.view='confirm';pickedImage='';render()}
function startAddOnDate(key){const i=blankItem();i.method='local';i.status='予定';i.eventAt=new Date(key+'T00:00:00').toISOString();i.allDay=true;state.candidates=[i];state.originalCandidates=null;state.editBase=null;state.errors=[];state.duplicateChoices={};state.editing=false;state.formDetailsOpen=false;state.view='confirm';pickedImage='';render()}
function showDaySheet(key){const seen=new Set(),entries=(calendarEvents().labels[key]||[]).filter(e=>!seen.has(e.item.id)&&seen.add(e.item.id));
 if(!entries.length){startAddOnDate(key);return}
 state.overlayOpen=true;syncHistory();const d=new Date(key+'T00:00:00');
 $('#overlay').innerHTML=`<div class="sheet-backdrop"><div class="sheet" style="max-height:72vh;overflow:auto"><button data-day-add>追加（${d.getMonth()+1}月${d.getDate()}日）</button>${entries.map((e,idx)=>`<button data-day-edit="${idx}">編集：${esc(e.label)}</button>`).join('')}<button class="cancel" data-day-cancel>キャンセル</button></div></div>`;
 const close=()=>{$('#overlay').innerHTML='';state.overlayOpen=false};
 $('[data-day-cancel]').onclick=()=>{close();syncHistory()};
 $('[data-day-add]').onclick=()=>{close();state.replaceNextNav=true;startAddOnDate(key)};
 $$('[data-day-edit]').forEach(b=>b.onclick=()=>{close();state.replaceNextNav=true;startEdit(entries[Number(b.dataset.dayEdit)].item)})}
let dayLongPressAt=0;
function bindLongPress(){$$('[data-longpress]').forEach(el=>{let timer=null,fired=false;const fire=()=>{fired=true;const item=items.find(i=>i.id===el.dataset.detail);if(!item)return;if(el.dataset.longpress==='home')showPreview(item);else showSheet(item)};el.addEventListener('contextmenu',e=>{e.preventDefault();clearTimeout(timer);fire()});el.addEventListener('pointerdown',e=>{if(e.button!==0)return;fired=false;timer=setTimeout(fire,520)});['pointerup','pointerleave','pointercancel'].forEach(ev=>el.addEventListener(ev,()=>clearTimeout(timer)));el.addEventListener('click',e=>{if(fired){e.preventDefault();e.stopImmediatePropagation()}},true)});
 $$('[data-link-longpress]').forEach(el=>{let timer=null,fired=false,sx=0,sy=0;const fire=()=>{fired=true;const link=links.find(l=>l.id===el.dataset.linkLongpress);if(link&&!link.deletedAt)showLinkSheet(link)};el.addEventListener('contextmenu',e=>{e.preventDefault();if(e.target.closest('button'))return;clearTimeout(timer);fire()});el.addEventListener('pointerdown',e=>{if(e.button!==0||e.target.closest('button'))return;fired=false;sx=e.clientX;sy=e.clientY;timer=setTimeout(fire,520)});el.addEventListener('pointermove',e=>{if(Math.abs(e.clientX-sx)>10||Math.abs(e.clientY-sy)>10)clearTimeout(timer)});['pointerup','pointerleave','pointercancel'].forEach(ev=>el.addEventListener(ev,()=>clearTimeout(timer)));el.addEventListener('click',e=>{if(fired){e.preventDefault();e.stopPropagation()}},true)});
 $$('[data-day]').forEach(el=>{let timer=null,sx=0,sy=0;const fire=()=>{dayLongPressAt=Date.now();showDaySheet(el.dataset.day)};el.addEventListener('contextmenu',e=>{e.preventDefault();clearTimeout(timer);fire()});el.addEventListener('pointerdown',e=>{if(e.button!==0)return;sx=e.clientX;sy=e.clientY;timer=setTimeout(fire,520)});el.addEventListener('pointermove',e=>{if(Math.abs(e.clientX-sx)>10||Math.abs(e.clientY-sy)>10)clearTimeout(timer)});['pointerup','pointerleave','pointercancel'].forEach(ev=>el.addEventListener(ev,()=>clearTimeout(timer)))})}
function bind(){$$('[data-tab]').forEach(b=>b.onclick=()=>{state.tab=b.dataset.tab;state.view='main';render()});
 $$('[data-detail]').forEach(b=>b.onclick=()=>{state.detailId=b.dataset.detail;state.view='detail';render()});
 $$('[data-back]').forEach(b=>b.onclick=()=>{captureDrafts();state.view=state.view==='linkEdit'?(state.linkFolder?'linkFolder':'main'):state.view==='filterEdit'?'filter':['notification','ai','account','gmail','trash'].includes(state.view)?'settings':'main';state.editing=false;render()});
 $$('[data-settings]').forEach(b=>b.onclick=()=>{state.view='settings';render()});
 $$('[data-register]').forEach(b=>b.onclick=()=>{pickedImage='';state.view='register';render()});
 $$('[data-month]').forEach(b=>b.onclick=()=>{state.month=new Date(state.month.getFullYear(),state.month.getMonth()+Number(b.dataset.month),1);render()});
 $$('[data-summary-month]').forEach(b=>b.onclick=()=>{state.summaryMonth=new Date(state.summaryMonth.getFullYear(),state.summaryMonth.getMonth()+Number(b.dataset.summaryMonth),1);state.worksExpanded=false;render()});
 $$('[data-day]').forEach(b=>b.onclick=()=>{if(Date.now()-dayLongPressAt<800)return;document.getElementById('upcoming')?.scrollIntoView({behavior:'smooth'})});
 const search=$('#search');if(search)search.oninput=()=>{state.search=search.value;render()};
 $$('input[name$="-place"]').forEach(el=>{el.oninput=()=>{const h=el.closest('.place-wrap')?.querySelector('[data-place-hint]');if(h)h.innerHTML=placeHintHtml(el.value)}});
 $$('[data-filter]').forEach(b=>b.onclick=()=>{state.view='filter';render()});
 $$('[data-filter-set]').forEach(b=>b.onclick=()=>{const [k,v]=b.dataset.filterSet.split(/:(.*)/s).filter(Boolean);state.filter[k]=v;render()});
 $$('[data-filter-edit]').forEach(b=>b.onclick=()=>{state.view='filterEdit';render()});
 $$('[data-works-expand]').forEach(b=>b.onclick=()=>{state.worksExpanded=true;render()});
 $$('[data-edit]').forEach(b=>b.onclick=()=>startEdit(items.find(i=>i.id===b.dataset.edit)));
 $$('[data-complete]').forEach(b=>b.onclick=async()=>{const i=items.find(x=>x.id===b.dataset.complete);if(!i)return;const base=structuredClone(i);const next={...i,status:i.method==='online'?'到着済':'購入済',...(i.method==='online'?{arrivalAt:new Date().toISOString()}:{})};await saveItem(next,{base,manual:true});render()});
 $$('[data-bought]').forEach(b=>b.onclick=async()=>{const i=items.find(x=>x.id===b.dataset.bought);if(!i)return;const base=structuredClone(i);await saveItem({...i,status:'配送待ち',purchaseAt:i.purchaseAt||new Date().toISOString()},{base,manual:true});render()});
 $$('[data-pick-image]').forEach(b=>b.onclick=e=>{e.preventDefault();$('#fileInput').click()});
 $$('[data-image-delete]').forEach(b=>b.onclick=()=>{if(state.candidates?.length===1){state.candidates[0]=readForm(state.candidates[0]);state.candidates[0].image='';pickedImage=''}render()});
 $$('[data-image-url-apply]').forEach(b=>b.onclick=()=>{const url=$('#imageUrlInput')?.value.trim();if(!url){toast('画像URLを入力してください');return}if(state.candidates?.length===1){state.candidates[0]=readForm(state.candidates[0]);state.candidates[0].image=url;pickedImage=''}render()});
 const itemFormEl=$('#itemForm');if(itemFormEl)itemFormEl.onsubmit=e=>e.preventDefault();
 $$('[data-extract]').forEach(b=>b.onclick=async()=>{b.disabled=true;b.textContent='読み取り中';const source=$('#sourceText').value,target=$('#targetName').value.trim();state.registerDraft={source,target};const res=await geminiExtract(source,target);state.candidates=res.items;state.originalCandidates=structuredClone(res.items);state.editBase=null;state.errors=res.errors;state.duplicateChoices={};state.editing=false;state.view='confirm';render()});
 $$('[data-reminder-select]').forEach(selEl=>{selEl.onchange=()=>{const customEl=selEl.closest('.cal-row')?.querySelector('[data-reminder-custom]');if(customEl)customEl.hidden=selEl.value!=='custom'}});
 $$('[data-allday-toggle]').forEach(b=>b.onclick=()=>{const cur=readForm(state.candidates[0]);cur.allDay=!cur.allDay;if(cur.allDay){const atMidnight=v=>v?new Date(dateKey(v)+'T00:00:00').toISOString():'';cur.eventAt=atMidnight(cur.eventAt);cur.eventEndAt=atMidnight(cur.eventEndAt);cur.saleStartAt=atMidnight(cur.saleStartAt)}state.candidates[0]=cur;render()});
 $$('[data-method]').forEach(b=>b.onclick=()=>{const cur=readForm(state.candidates[0]);cur.method=b.dataset.method;if(cur.method==='online'){if(!cur.saleStartAt&&cur.eventAt)cur.saleStartAt=cur.eventAt;if(cur.status==='購入済')cur.status='配送待ち'}else if(!cur.eventAt)cur.eventAt=cur.saleStartAt||cur.deliveryAt||'';state.candidates[0]=cur;render()});
 $$('[data-dup-choice]').forEach(b=>b.onclick=()=>{const [idx,choice]=b.dataset.dupChoice.split(':');if(state.candidates?.length===1)state.candidates[0]=readForm(state.candidates[0]);state.duplicateChoices[idx]=choice;render()});
 $$('[data-back-register]').forEach(b=>b.onclick=()=>{state.view='register';render()});
 $$('[data-save-candidates]').forEach(b=>b.onclick=async()=>{
  const single=state.candidates?.length===1;
  const entries=(state.candidates||[]).map((item,idx)=>({item,idx})).filter(({idx})=>single||document.querySelector(`[data-candidate="${idx}"]`)?.checked);
  for(const {item:raw,idx} of entries){
   let i=single?readForm(raw):normalizeItem(raw);
   const orig=state.originalCandidates?.[idx];
   if(orig&&single){const diff={};for(const f of ITEM_FIELDS.filter(f=>f.correction))if(!valuesEqual(normalizeItem(orig)[f.key],i[f.key]))diff[f.key]={from:orig[f.key],to:i[f.key]};if(Object.keys(diff).length){settings.corrections.push(diff);persistSettings()}}
   if(i.image?.startsWith('data:'))i.themeColor=await themeFromImage(i.image);
   const dup=state.editing?null:duplicateOf(i);
   if(dup&&state.duplicateChoices[idx]==='update'){
    // フォームで見えている項目は空欄含め意図として重ね、それ以外は既存の補完済み値を残す。
    // 複数候補（フォームなし）は空欄で既存を消さない。
    const formKeys=ITEM_FIELDS.filter(f=>f.form).map(f=>f.key).concat(['method','allDay','image','themeColor']);
    const userEditedKeys=single&&orig?formKeys.filter(k=>!valuesEqual(normalizeItem(orig)[k],i[k])):[];
    const merged=single?overlayKeys(dup,i,formKeys,{userEditedKeys}):overlayNonEmpty(dup,i,{confirmed:true});
    await saveItem(merged,{base:dup,manual:single,allowOverwriteKeys:single?formKeys:['name','work','price','quantity','shop','status','purchaseAt','deliveryAt','deliveryText','orderNumber']});
   }else if(state.editing){
    await saveItem(i,{base:state.editBase,manual:true});
   }else{
    const clearedKeys=single&&orig?ITEM_FIELDS.filter(f=>!isEmptyValue(f,normalizeItem(orig)[f.key])&&isEmptyValue(f,i[f.key])).map(f=>f.key):[];
    await saveItem(i,{manual:true,manualKeys:clearedKeys});
   }
  }
  pickedImage='';state.editBase=null;state.registerDraft=null;state.view='main';state.tab='goods';state.replaceNextNav=true;toast(state.editing?'保存しました':'登録しました');state.editing=false;render()});
 $$('[data-setting]').forEach(b=>b.onclick=async()=>{const a=b.dataset.setting;if(a==='export'){const blob=new Blob([JSON.stringify({version:2,exportedAt:new Date().toISOString(),items:items.map(exportItem),links,settings:{notification:settings.notification,filters:settings.filters}},null,2)],{type:'application/json'});const aEl=document.createElement('a');aEl.href=URL.createObjectURL(blob);aEl.download='goods-log.json';aEl.click()}else if(a==='import')$('#importInput').click();else{state.view=a==='filter'?'filterEdit':a;render()}});
 $$('[data-notification-toggle]').forEach(b=>b.onclick=async()=>{if(settings.notification.enabled){settings.notification.enabled=false;if(fb&&state.authUser)await fb.setDoc(fb.doc(fb.db,'users',state.authUser.uid,'devices',settings.deviceId),{notificationsEnabled:false,updatedAt:new Date()},{merge:true}).catch(()=>{});await saveNotificationSettings(false);render()}else await enableNotifications()});
 $$('[data-save-notification]').forEach(b=>b.onclick=async()=>{$$('[data-lead]').forEach(inp=>{const [k,f]=inp.dataset.lead.split(':');settings.notification[k][f]=Number(inp.value)||0});await saveNotificationSettings();render()});
 $$('[data-save-ai]').forEach(b=>b.onclick=()=>{settings.geminiKey=$('#geminiKey').value.trim();const selected=$('#geminiModel').value;if(selected===GEMINI_LATEST){const wasAuto=settings.geminiModelMode==='auto';if(!wasAuto){settings.geminiAutoBaseModel=settings.geminiModel&&settings.geminiModel!==GEMINI_LATEST?settings.geminiModel:'gemini-4-hydrogen';settings.geminiResolvedModel=state.pendingGeminiResolvedModel||settings.geminiAutoBaseModel;settings.geminiModelCheckedAt=state.pendingGeminiResolvedModel?Date.now():0}settings.geminiModelMode='auto';settings.geminiModel=GEMINI_LATEST}else{settings.geminiModelMode=selected?'manual':'';settings.geminiModel=selected;settings.geminiResolvedModel=selected}state.pendingGeminiResolvedModel='';persistSettings();toast('保存しました');state.view='settings';render();refreshGeminiModel()});
 $$('[data-load-models]').forEach(b=>b.onclick=async()=>{settings.geminiKey=$('#geminiKey').value.trim();if(!settings.geminiKey){toast('APIキーを入力してください');return}const selectedBefore=$('#geminiModel').value;b.disabled=true;try{const rawModels=await fetchGeminiModels();const models=rawModels.filter(m=>(m.supportedGenerationMethods||m.supportedActions||[]).includes('generateContent')).map(geminiModelId);const base=settings.geminiModelMode==='auto'?(settings.geminiAutoBaseModel||'gemini-4-hydrogen'):(settings.geminiModel&&settings.geminiModel!==GEMINI_LATEST?settings.geminiModel:'gemini-4-hydrogen');const resolved=resolveGeminiSuccessor(rawModels,base,settings.geminiResolvedModel);state.pendingGeminiResolvedModel=resolved;if(settings.geminiModelMode==='auto'){settings.geminiResolvedModel=resolved;settings.geminiModelCheckedAt=Date.now();persistSettings()}$('#geminiModel').innerHTML=`<option value="${GEMINI_LATEST}" ${selectedBefore===GEMINI_LATEST?'selected':''}>最新（自動）: ${esc(resolved)}</option><option value="" ${!selectedBefore?'selected':''}>未選択</option>`+models.map(m=>`<option ${m===selectedBefore?'selected':''}>${esc(m)}</option>`).join('');toast('モデルを読み込みました')}catch{toast('モデルを読み込めませんでした')}b.disabled=false});
 $$('[data-save-firebase]').forEach(b=>b.onclick=async()=>{const parsedConfig=parseFirebaseConfig($('#firebaseConfig').value.trim());if(!parsedConfig){toast('Firebase設定を確認してください');return}settings.firebaseConfig=JSON.stringify(parsedConfig);settings.vapidKey=$('#vapidKey').value.trim();persistSettings();toast('保存しました');location.reload()});
 $$('[data-login]').forEach(b=>b.onclick=async()=>{if(!fb){toast('Firebase設定を保存してください');return}try{await fb.signInWithPopup(fb.auth,new fb.GoogleAuthProvider());render()}catch(e){toast('ログインできませんでした');console.warn(e)}});
 $$('[data-logout]').forEach(b=>b.onclick=async()=>{await fb?.signOut(fb.auth);state.view='main';state.replaceNextNav=true;render()});
 $$('[data-filter-add]').forEach(b=>b.onclick=()=>{const key=b.dataset.filterAdd,v=$('#add-'+key).value.trim();if(v&&!settings.filters[key].includes(v)){settings.filters[key].push(v);persistSettings();render()}});
 $$('[data-filter-delete]').forEach(b=>b.onclick=()=>{const [key,idx]=b.dataset.filterDelete.split(':');settings.filters[key].splice(Number(idx),1);persistSettings();render()});
 $$('[data-restore]').forEach(b=>b.onclick=async()=>{const i=items.find(x=>x.id===b.dataset.restore);if(!i)return;const base=structuredClone(i);await saveItem({...i,deletedAt:''},{base,manual:true});render()});
 $$('[data-pending]').forEach(b=>b.onclick=async()=>{const [pid,choice]=b.dataset.pending.split(':');const p=state.pending.find(x=>x.id===pid);if(!p)return;let cand=fromCloud(uid(),p.candidate||{});const ex=choice==='update'&&p.existingGoodsId?items.find(i=>i.id===p.existingGoodsId):null;if(choice==='dismiss'){}else if(ex)await saveItem(overlayNonEmpty(ex,cand,{confirmed:true}),{base:ex,allowOverwriteKeys:['name','work','price','quantity','shop','status','purchaseAt','deliveryAt','deliveryText','orderNumber']});else await saveItem(cand);if(fb&&state.authUser)await fb.setDoc(fb.doc(fb.db,'users',state.authUser.uid,'pendingConfirmations',pid),{status:'done',choice,updatedAt:new Date()},{merge:true});state.pending=state.pending.filter(x=>x.id!==pid);toast('保存しました');render()});
 $$('[data-link-folder]').forEach(b=>b.onclick=()=>{state.linkFolder=b.dataset.linkFolder;state.linkDraftUrl='';state.view='linkFolder';render()});
 $$('[data-link-add]').forEach(b=>b.onclick=()=>{state.linkEditId=null;state.linkDraft=null;state.linkEditBase=null;state.linkDraftUrl=$('#linkPaste')?.value.trim()||state.linkDraftUrl||'';state.view='linkEdit';render()});
 const linkPaste=$('#linkPaste');if(linkPaste)linkPaste.onkeydown=e=>{if(e.key==='Enter'){state.linkDraftUrl=linkPaste.value.trim();state.linkEditId=null;state.linkDraft=null;state.linkEditBase=null;state.view='linkEdit';render()}};
 $$('[data-link-edit]').forEach(b=>b.onclick=()=>{state.linkEditId=b.dataset.linkEdit;state.linkDraft=null;state.linkEditBase=structuredClone(links.find(x=>x.id===b.dataset.linkEdit)||null);state.view='linkEdit';render()});
 $$('[data-link-delete]').forEach(b=>b.onclick=async()=>{const l=links.find(x=>x.id===b.dataset.linkDelete);if(!l)return;const base=structuredClone(l);await saveLink({...l,deletedAt:new Date().toISOString()},{base});toast('削除しました');render()});
 $$('[data-link-pick-image]').forEach(b=>b.onclick=e=>{e.preventDefault();readLinkDraft();$('#fileInput').click()});
 $$('[data-link-image-delete]').forEach(b=>b.onclick=()=>{readLinkDraft();state.linkDraft.previewImage='';state.linkDraft.previewManual=true;state.linkDraft.previewStatus='manual';render()});
 $$('[data-link-image-url-apply]').forEach(b=>b.onclick=()=>{const url=$('#linkImageUrlInput')?.value.trim();if(!url){toast('画像URLを入力してください');return}readLinkDraft();state.linkDraft.previewImage=url;state.linkDraft.previewManual=true;state.linkDraft.previewStatus='manual';render()});
 $$('[data-link-save]').forEach(b=>b.onclick=async()=>{readLinkDraft();const l=structuredClone(state.linkDraft||blankLink());l.url=normalizeLinkUrl(l.url);if(!l.url){toast('URLを入力してください');return}l.folder=l.folder||'イベント・ショップ';b.disabled=true;b.textContent='保存中';await fetchLinkPreview(l);const saved=await saveLink(l,{base:state.linkEditBase});state.linkEditBase=null;state.linkFolder=saved.folder;state.linkDraftUrl='';state.linkDraft=null;state.view='linkFolder';state.replaceNextNav=true;toast('保存しました');render()});
 bindLongPress();
 let touchX=null;const cal=$('#calendar');if(cal){cal.ontouchstart=e=>touchX=e.touches[0].clientX;cal.ontouchend=e=>{const dx=e.changedTouches[0].clientX-touchX;if(Math.abs(dx)>55){state.month=new Date(state.month.getFullYear(),state.month.getMonth()+(dx<0?1:-1),1);render()}}}}
$('#fileInput').addEventListener('change',async e=>{const f=e.target.files[0];if(!f)return;pickedImage=await compressImage(f);if(state.view==='linkEdit'&&state.linkDraft){state.linkDraft.previewImage=pickedImage;state.linkDraft.previewManual=true;state.linkDraft.previewStatus='manual'}else if(state.view==='confirm'&&state.candidates?.length===1){state.candidates[0]=readForm(state.candidates[0]);state.candidates[0].image=pickedImage;state.candidates[0].themeColor=await themeFromImage(pickedImage)}render();e.target.value=''});
function normalizeImportedSettings(raw){
 if(!raw||typeof raw!=='object')return null;
 const out={};
 if(raw.notification&&typeof raw.notification==='object'){
  const lead=v=>({y:+v?.y||0,mo:+v?.mo||0,d:+v?.d||0,h:+v?.h||0,mi:+v?.mi||0});
  out.notification={enabled:!!raw.notification.enabled,sale:lead(raw.notification.sale),delivery:lead(raw.notification.delivery),local:lead(raw.notification.local)};
 }
 if(raw.filters&&typeof raw.filters==='object'){
  const list=(v,fallback)=>{const arr=Array.isArray(v)?[...new Set(v.map(x=>String(x).trim()).filter(Boolean))]:[];return arr.length?arr:structuredClone(fallback)};
  out.filters={status:list(raw.filters.status,DEFAULT_FILTERS.status),method:list(raw.filters.method,DEFAULT_FILTERS.method)};
 }
 return Object.keys(out).length?out:null;
}
$('#importInput').addEventListener('change',async e=>{
 const f=e.target.files[0];e.target.value='';if(!f)return;
 try{
  const j=JSON.parse(await f.text());
  if(!j||!Array.isArray(j.items))throw new Error('items missing');
  const byId=new Map();for(const raw of j.items){const item=importItem(raw);byId.set(item.id,item)}
  const importedItems=[...byId.values()];
  const importedLinks=Array.isArray(j.links)?j.links.map(normalizeLink):null;
  const importedSettings=normalizeImportedSettings(j.settings);
  const lines=[`グッズ ${importedItems.length}件を読み込みます。`,`現在のグッズ ${items.length}件と置き換えます。`];
  if(importedLinks)lines.push(`リンク ${importedLinks.length}件も置き換えます（現在 ${links.length}件）。`);
  if(importedSettings)lines.push('通知・フィルター設定も復元します。');
  lines.push('よろしいですか？');
  if(!confirm(lines.join('\n')))return;
  items=importedItems;
  if(importedLinks)links=importedLinks;
  if(importedSettings){
   if(importedSettings.notification)settings.notification=importedSettings.notification;
   if(importedSettings.filters)settings.filters=importedSettings.filters;
   persistSettings();
  }
  persistItems();persistLinks();
  for(const i of items)await cloudSave(i);
  if(importedLinks)for(const l of links)await cloudSaveLink(l);
  if(importedSettings?.notification)await saveNotificationSettings(false);
  toast(`読み込みました（グッズ${items.length}件）`);render();
 }catch(err){console.warn(err);toast('読み込めませんでした')}
});
document.addEventListener('contextmenu',e=>{if(e.target.closest('[data-longpress],[data-link-longpress],[data-day]'))e.preventDefault()});
if('serviceWorker' in navigator){const hadController=!!navigator.serviceWorker.controller;navigator.serviceWorker.addEventListener('controllerchange',()=>{if(hadController&&!sessionStorage.getItem('gl-sw-reloaded')){sessionStorage.setItem('gl-sw-reloaded','1');location.reload()}});navigator.serviceWorker.register(settings.firebaseConfig?'sw.js?v=86&config='+encodeURIComponent(settings.firebaseConfig):'sw.js?v=86',{updateViaCache:'none'}).then(r=>r.update()).catch(()=>{})}
persistSettings();render();initFirebase();refreshGeminiModel();
