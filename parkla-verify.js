const crypto = require('crypto');
const ddl = `
ALTER TABLE parkla_push_tercih ADD COLUMN IF NOT EXISTS dogrulama_acik boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS parkla_dogrulama_istek (
 id uuid PRIMARY KEY, park_id bigint NOT NULL, fiziksel_id bigint NOT NULL,
 isteyen_id bigint NOT NULL REFERENCES kullanicilar(id) ON DELETE CASCADE,
 park_surumu timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL, claimed_at timestamptz,
 completed_at timestamptz, dogrulayan_id bigint, sonuc text CHECK(sonuc IN ('bos','dolu'))
);
CREATE INDEX IF NOT EXISTS parkla_dogrulama_isteyen_idx ON parkla_dogrulama_istek(isteyen_id,created_at);
CREATE INDEX IF NOT EXISTS parkla_dogrulama_nokta_idx ON parkla_dogrulama_istek(fiziksel_id,created_at);
CREATE TABLE IF NOT EXISTS parkla_dogrulama_alici (
 istek_id uuid REFERENCES parkla_dogrulama_istek(id) ON DELETE CASCADE,
 kullanici_id bigint REFERENCES kullanicilar(id) ON DELETE CASCADE,
 accepted_at timestamptz, ignored_at timestamptz, PRIMARY KEY(istek_id,kullanici_id)
);
`;
async function migrate(pool){await pool.query(ddl);}
const active = `p.durum='bos' AND p.ai_onayli_mi=true AND COALESCE(p.guncellenme_tarihi,p.olusturulma_tarihi)>clock_timestamp()-interval '15 minutes'`;
const valid = `r.completed_at IS NULL AND r.expires_at>clock_timestamp() AND ${active} AND COALESCE(p.guncellenme_tarihi,p.olusturulma_tarihi)=r.park_surumu`;
const eligible = `SELECT DISTINCT c.id,c.kullanici_id,c.fcm_token,c.guncellenme_tarihi::text AS token_version
 FROM parkla_dogrulama_istek r JOIN park_noktalari p ON p.id=r.park_id
 JOIN parkla_push_konum l ON ST_DWithin(l.konum,p.konum,5000)
 JOIN kullanici_cihaz_tokenlari c ON c.id=l.cihaz_id AND c.kullanici_id=l.kullanici_id
 JOIN parkla_push_tercih t ON t.kullanici_id=c.kullanici_id
 WHERE r.id=$1 AND ${valid}
 AND c.aktif=true AND c.kullanici_id<>r.isteyen_id
 AND t.bildirimler_acik=true AND t.dogrulama_acik=true
 AND l.guncelleme>clock_timestamp()-interval '10 minutes'
 AND ST_DWithin(l.konum,p.konum,t.mesafe_metre)`;
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);
const idOk=x=>(typeof x==='string'||(typeof x==='number'&&Number.isSafeInteger(x)))&&/^\d{1,18}$/.test(String(x))&&BigInt(x)>0n;
const fail=(s,k,m)=>Object.assign(new Error(m),{parkHttpStatus:s,parkYaniti:{kod:k,hata:m}});
async function tx(pool,fn){
 const c=await pool.connect();
 try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(7130615)');const v=await fn(c);await c.query('COMMIT');return v;}
 catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
async function lookup(db,id,user){
 if(!uuid(id))throw fail(400,'ISTEK_ID_GECERSIZ','Geçerli doğrulama isteği gerekli.');
 const row=(await db.query(`SELECT r.*,a.accepted_at,a.ignored_at,p.enlem,p.boylam,
   a.kullanici_id AS alici_id,(${valid}) AS aktif
   FROM parkla_dogrulama_istek r JOIN park_noktalari p ON p.id=r.park_id
   LEFT JOIN parkla_dogrulama_alici a ON a.istek_id=r.id AND a.kullanici_id=$2
   WHERE r.id=$1 AND (r.isteyen_id=$2 OR a.kullanici_id=$2)`,[id,user])).rows[0];
 if(!row)throw fail(404,'ISTEK_YOK','Doğrulama isteği bulunamadı.');
 return row;
}
function state(r){return r.completed_at?'tamamlandi':!r.aktif?'suresi_doldu':r.ignored_at?'yoksayildi':r.accepted_at?'kabul_edildi':'bekliyor';}
function open(r,user){
 if(String(r.isteyen_id)===String(user)||!r.alici_id)throw fail(403,'KENDI_ISTEGI','Kendi isteğinizi doğrulayamazsınız.');
 if(r.completed_at)throw fail(409,'ISTEK_TAMAMLANDI','Doğrulama isteği zaten tamamlandı.');
 if(!r.aktif)throw fail(410,'ISTEK_SURESI_DOLDU','Doğrulama isteğinin süresi doldu veya park durumu değişti.');
 if(r.ignored_at)throw fail(409,'ISTEK_YOKSAYILDI','Bu isteği görmezden geldiniz.');
}
function near(r,p,final,completion){
 const d=final.meters(p,{lat:Number(r.enlem),lng:Number(r.boylam)});
 if(!Number.isFinite(d)||!Number.isFinite(p.accuracy)||d+p.accuracy>50||(completion&&d>6))
  throw fail(400,'DOGRULAMA_KONUM_UZAK','Park noktasına yaklaşın ve güncel GPS ölçümü alın.');
}
async function opted(db,user){
 const q=await db.query('SELECT 1 FROM parkla_push_tercih WHERE kullanici_id=$1 AND bildirimler_acik=true AND dogrulama_acik=true',[user]);
 if(!q.rowCount)throw fail(403,'DOGRULAMA_KAPALI','Doğrulama bildirimlerini etkinleştirin.');
}
async function check(db,id,user,cekim,parkId,final){
 const r=await lookup(db,id,user);open(r,user);
 if(!r.accepted_at)throw fail(409,'ISTEK_KABUL_GEREKLI','Önce doğrulama isteğini kabul edin.');
 await opted(db,user);
 if(String(r.park_id)!==String(parkId))throw fail(400,'ISTEK_PARK_UYUSMAZ','İstek farklı bir park noktasına ait.');
 near(r,cekim.p,final,true);
 if(!Number.isFinite(cekim.captured)||Date.now()-cekim.captured>180000||cekim.captured>Date.now()+5000)throw fail(410,'YENI_CEKIM_GEREKLI','Fotoğrafın süresi doldu. Yeni fotoğraf çekin.');
 const q=await db.query(`SELECT 1 FROM parkla_cekis_izinleri c JOIN parkla_dogrulama_alici a ON a.istek_id=$2 AND a.kullanici_id=$3
 WHERE c.id=$1 AND c.kullanici_id=$3 AND c.created_at>=a.accepted_at AND $4::timestamptz>=a.accepted_at`,[cekim.id,id,user,new Date(cekim.captured).toISOString()]);
 if(!q.rowCount)throw fail(409,'YENI_CEKIM_GEREKLI','İsteği kabul ettikten sonra yeni çekim izni ve fotoğraf alın.');
 return r;
}
async function complete(db,id,user,park){
 const q=await db.query('UPDATE parkla_dogrulama_istek SET completed_at=clock_timestamp(),dogrulayan_id=$2,sonuc=$3 WHERE id=$1 AND completed_at IS NULL AND expires_at>clock_timestamp() RETURNING id',[id,user,park.durum]);
 if(!q.rowCount)throw fail(410,'ISTEK_SURESI_DOLDU','Doğrulama isteği artık geçerli değil.');
}
function view(r){return {dogrulama_id:r.id,park_id:r.park_id,durum:state(r),expires_at:r.expires_at,park_durumu:r.sonuc||null};}
async function drain(pool,messaging,ready){
 if(!ready())return;
 for(let i=0;i<20;i++){
  const r=(await pool.query(`WITH q AS (SELECT id FROM parkla_dogrulama_istek WHERE claimed_at IS NULL AND completed_at IS NULL AND expires_at>clock_timestamp() ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
  UPDATE parkla_dogrulama_istek r SET claimed_at=clock_timestamp() FROM q WHERE r.id=q.id RETURNING r.id,r.park_id,r.expires_at`)).rows[0];
  if(!r)break;
  const devices=(await pool.query(eligible+` AND EXISTS (SELECT 1 FROM parkla_dogrulama_alici a WHERE a.istek_id=r.id AND a.kullanici_id=c.kullanici_id AND a.ignored_at IS NULL AND a.accepted_at IS NULL) ORDER BY c.id`,[r.id])).rows;
  for(let j=0;j<devices.length;j+=500){
   const batch=devices.slice(j,j+500),ttl=Math.floor((+new Date(r.expires_at)-Date.now())/1000);
   if(ttl<=0)break;
   try{
    const result=await messaging().sendEachForMulticast({tokens:batch.map(x=>x.fcm_token),notification:{title:'Bu park yeri hâlâ boş mu?',body:'Yakınındaki park yerini yeni fotoğrafla doğrula.'},data:{tip:'park_dogrulama',ekran:'park_dogrulama',dogrulama_id:r.id,park_id:String(r.park_id),expires_at:new Date(r.expires_at).toISOString()},android:{ttl:ttl*1000},apns:{headers:{'apns-expiration':String(Math.floor(+new Date(r.expires_at)/1000))}},webpush:{headers:{TTL:String(ttl)},notification:{tag:'dogrulama-'+r.id}}});
    for(let k=0;k<result.responses.length;k++)if(['messaging/registration-token-not-registered','messaging/invalid-registration-token'].includes(result.responses[k].error?.code)){
     const d=batch[k];await pool.query('DELETE FROM kullanici_cihaz_tokenlari WHERE id=$1 AND kullanici_id=$2 AND guncellenme_tarihi=$3::timestamptz',[d.id,d.kullanici_id,d.token_version]);
    }
   }catch(e){console.error('PARKLA_DOGRULAMA_PUSH',e.code||e.name);}
  }
 }
}
function register({app,pool,ready,auth,cron,messaging,firebaseReady,finalParkla:final}){
 const run=()=>ready().then(()=>drain(pool,messaging,firebaseReady)).catch(e=>console.error('PARKLA_DOGRULAMA_CRON',e.code||e.name));
 const handle=fn=>async(req,res)=>{try{await ready();await final.appCheck(req);await fn(req,res);}catch(e){final.reply(res,e);}};
 app.post('/api/park/dogrulama-istekleri',auth,handle(async(req,res)=>{
  const parkId=req.body?.park_id,user=req.kullanici.id;
  if(!idOk(parkId))throw fail(400,'PARK_ID_GECERSIZ','Geçerli park_id gerekli.');
  const result=await tx(pool,async c=>{
   const p=(await c.query(`SELECT p.id, COALESCE(p.parkla_fiziksel_id,p.id) AS fiziksel_id, COALESCE(p.guncellenme_tarihi,p.olusturulma_tarihi)::text AS surum
    FROM park_noktalari p WHERE id=$1 AND ${active} AND EXISTS(SELECT 1 FROM parkla_il_siniri b WHERE b.id=34 AND ST_Covers(b.geom,p.konum::geometry))`,[parkId])).rows[0];
   if(!p)throw fail(410,'PARK_AKTIF_DEGIL','Bu park noktası artık aktif değil.');
   const q=await c.query(`SELECT 1 FROM parkla_dogrulama_istek r JOIN park_noktalari p ON p.id=r.park_id
    WHERE r.fiziksel_id=$1 AND ((${valid}) OR r.created_at>clock_timestamp()-interval '5 minutes') LIMIT 1`,[p.fiziksel_id]);
   if(q.rowCount)throw fail(429,'DOGRULAMA_BEKLE','Bu nokta için tekrar istek göndermeden önce bekleyin.');
   const count=(await c.query("SELECT COUNT(*)::int AS n FROM parkla_dogrulama_istek WHERE isteyen_id=$1 AND created_at>clock_timestamp()-interval '1 hour'",[user])).rows[0].n;
   if(count>=5)throw fail(429,'DOGRULAMA_LIMIT','Saatte en fazla 5 doğrulama isteği gönderebilirsiniz.');
   const r=(await c.query(`INSERT INTO parkla_dogrulama_istek(id,park_id,fiziksel_id,isteyen_id,park_surumu,expires_at)
     VALUES($1,$2,$3,$4,$5,LEAST(clock_timestamp()+interval '5 minutes',$5::timestamptz+interval '15 minutes')) RETURNING *`,[crypto.randomUUID(),parkId,p.fiziksel_id,user,p.surum])).rows[0];
   if(+new Date(r.expires_at)<=Date.now())throw fail(410,'PARK_AKTIF_DEGIL','Park noktası artık aktif değil.');
   const users=[...new Set((await c.query(eligible,[r.id])).rows.map(d=>String(d.kullanici_id)))];
   if(users.length)await c.query('INSERT INTO parkla_dogrulama_alici(istek_id,kullanici_id) SELECT $1,unnest($2::bigint[])',[r.id,users]);
   return {...view({...r,aktif:true}),bildirim_kuyruga_alindi:users.length>0};
  });
  res.status(201).json(result);void run();
 }));
 app.get('/api/park/dogrulama-istekleri',auth,handle(async(req,res)=>{
  const q=await pool.query(`SELECT r.*,a.accepted_at,a.ignored_at,(${valid}) AS aktif FROM parkla_dogrulama_istek r
   JOIN park_noktalari p ON p.id=r.park_id JOIN parkla_dogrulama_alici a ON a.istek_id=r.id
   JOIN parkla_push_tercih t ON t.kullanici_id=a.kullanici_id
   WHERE a.kullanici_id=$1 AND a.ignored_at IS NULL AND t.dogrulama_acik AND t.bildirimler_acik AND ${valid} ORDER BY r.created_at DESC LIMIT 50`,[req.kullanici.id]);
  res.json(q.rows.map(view));
 }));
 app.get('/api/park/dogrulama-istekleri/:id',auth,handle(async(req,res)=>res.json(view(await lookup(pool,req.params.id,req.kullanici.id)))));
 app.post('/api/park/dogrulama-istekleri/:id/kabul',auth,handle(async(req,res)=>{
  const p=await final.inside(pool,final.fresh(req.body));
  const r=await tx(pool,async c=>{
   const row=await lookup(c,req.params.id,req.kullanici.id);open(row,req.kullanici.id);await opted(c,req.kullanici.id);near(row,p,final,false);
   await c.query('UPDATE parkla_dogrulama_alici SET accepted_at=COALESCE(accepted_at,clock_timestamp()) WHERE istek_id=$1 AND kullanici_id=$2',[row.id,req.kullanici.id]);
   return lookup(c,row.id,req.kullanici.id);
  });res.json(view(r));
 }));
 app.post('/api/park/dogrulama-istekleri/:id/yoksay',auth,handle(async(req,res)=>{
  await tx(pool,async c=>{
   const row=await lookup(c,req.params.id,req.kullanici.id);open(row,req.kullanici.id);
   await c.query('UPDATE parkla_dogrulama_alici SET ignored_at=clock_timestamp() WHERE istek_id=$1 AND kullanici_id=$2',[row.id,req.kullanici.id]);
  });res.json({durum:'yoksayildi'});
 }));
 cron.schedule('* * * * *',run);
 return {run};
}
module.exports={migrate,register,check,complete,state,near,open,drain,ddl};
