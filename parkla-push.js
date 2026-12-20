const ddl = `
CREATE TABLE IF NOT EXISTS parkla_push_tercih (
 kullanici_id bigint PRIMARY KEY REFERENCES kullanicilar(id) ON DELETE CASCADE,
 bildirimler_acik boolean NOT NULL DEFAULT true,
 yakin_park_acik boolean NOT NULL DEFAULT false,
 mesafe_metre integer NOT NULL DEFAULT 1000 CHECK(mesafe_metre BETWEEN 100 AND 5000)
);
CREATE TABLE IF NOT EXISTS parkla_push_konum (
 cihaz_id bigint PRIMARY KEY REFERENCES kullanici_cihaz_tokenlari(id) ON DELETE CASCADE,
 kullanici_id bigint NOT NULL REFERENCES kullanicilar(id) ON DELETE CASCADE,
 konum geography(Point,4326) NOT NULL,
 guncelleme timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS parkla_push_konum_gist ON parkla_push_konum USING gist(konum);
CREATE TABLE IF NOT EXISTS parkla_push_olay (
 park_id bigint PRIMARY KEY, bildiren_id bigint NOT NULL,
 expires_at timestamptz NOT NULL, claimed_at timestamptz
);
`;

async function migrate(pool){await pool.query(ddl);}
async function enqueue(client,park,user){
 if(park.durum!=='bos'||park.ai_onayli_mi!==true)return;
 await client.query(`INSERT INTO parkla_push_olay(park_id,bildiren_id,expires_at)
 VALUES($1,$2,$3::timestamptz+interval '15 minutes') ON CONFLICT DO NOTHING`,
 [park.id,user,park.guncellenme_tarihi||park.olusturulma_tarihi]);
}

const eligible=`
 SELECT c.id,c.kullanici_id,c.fcm_token,c.guncellenme_tarihi::text AS token_version
 FROM parkla_push_olay e JOIN park_noktalari p ON p.id=e.park_id
 JOIN parkla_push_konum l ON ST_DWithin(l.konum,p.konum,5000)
 JOIN kullanici_cihaz_tokenlari c ON c.id=l.cihaz_id AND c.kullanici_id=l.kullanici_id
 JOIN parkla_push_tercih t ON t.kullanici_id=c.kullanici_id
 WHERE e.park_id=$1 AND e.expires_at>clock_timestamp()
 AND p.durum='bos' AND p.ai_onayli_mi=true
 AND COALESCE(p.guncellenme_tarihi,p.olusturulma_tarihi)>clock_timestamp()-interval '15 minutes'
 AND c.aktif=true AND c.kullanici_id<>e.bildiren_id
 AND t.bildirimler_acik=true AND t.yakin_park_acik=true
 AND l.guncelleme>clock_timestamp()-interval '10 minutes'
 AND ST_DWithin(l.konum,p.konum,t.mesafe_metre)
 AND ($2::bigint[] IS NULL OR c.id=ANY($2))
 ORDER BY c.id`;

async function drain(pool,messaging,ready){
 await pool.query("DELETE FROM parkla_push_konum WHERE guncelleme<=clock_timestamp()-interval '10 minutes'");
 if(!ready())return;
 for(let i=0;i<20;i++){
  const event=(await pool.query(`WITH q AS (
   SELECT park_id FROM parkla_push_olay WHERE claimed_at IS NULL
   AND expires_at>clock_timestamp() ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED
  ) UPDATE parkla_push_olay e SET claimed_at=clock_timestamp() FROM q
  WHERE e.park_id=q.park_id RETURNING e.*`)).rows[0];
  if(!event)break;
  const candidates=(await pool.query(eligible,[event.park_id,null])).rows;
  for(let offset=0;offset<candidates.length;offset+=500){
   const ids=candidates.slice(offset,offset+500).map(r=>r.id);
   const devices=(await pool.query(eligible,[event.park_id,ids])).rows;
   const ttl=Math.floor((+new Date(event.expires_at)-Date.now())/1000);
   if(!devices.length||ttl<=0)continue;
   const title='Yakınında boş park yeri var!';
   const body='AI onaylı yeni park bildirimini haritada inceleyebilirsin.';
   try {
    const response=await messaging().sendEachForMulticast({
     tokens:devices.map(d=>d.fcm_token),
     notification:{title,body},
     data:{tip:'yakin_park',ekran:'park_detay',park_id:String(event.park_id),expires_at:new Date(event.expires_at).toISOString()},
     android:{priority:'high',ttl:ttl*1000},
     apns:{headers:{'apns-priority':'10','apns-expiration':String(Math.floor(+new Date(event.expires_at)/1000))}},
     webpush:{headers:{TTL:String(ttl)},notification:{tag:'park-'+event.park_id}}
    });
    for(let j=0;j<response.responses.length;j++){
     const code=response.responses[j].error?.code;
     if(['messaging/registration-token-not-registered','messaging/invalid-registration-token'].includes(code)){
      const d=devices[j];
      await pool.query('DELETE FROM kullanici_cihaz_tokenlari WHERE id=$1 AND kullanici_id=$2 AND guncellenme_tarihi=$3::timestamptz',[d.id,d.kullanici_id,d.token_version]);
     }
    }
   }catch(e){console.error('PARKLA_YAKIN_PUSH',e.code||e.name);}
  }
 }
}

function register({app,pool,ready,auth,cron,messaging,firebaseReady,finalParkla}){
 const handle=fn=>async(req,res)=>{try{await ready();await fn(req,res);}catch(e){finalParkla.reply(res,e);}};
 const fail=finalParkla.problem;
 const defaults={bildirimler_acik:true,yakin_park_acik:false,dogrulama_acik:false,mesafe_metre:1000};
 app.get('/api/bildirimler/tercihler',auth,handle(async(req,res)=>{
  const row=(await pool.query('SELECT bildirimler_acik,yakin_park_acik,dogrulama_acik,mesafe_metre FROM parkla_push_tercih WHERE kullanici_id=$1',[req.kullanici.id])).rows[0];
  res.json(row||defaults);
 }));
 app.put('/api/bildirimler/tercihler',auth,handle(async(req,res)=>{
  const b=req.body||{}, {bildirimler_acik,yakin_park_acik,mesafe_metre,dogrulama_acik}=b;
  if((dogrulama_acik!==undefined&&typeof dogrulama_acik!=='boolean')||typeof bildirimler_acik!=='boolean'||typeof yakin_park_acik!=='boolean'||!Number.isInteger(mesafe_metre)||mesafe_metre<100||mesafe_metre>5000)
   throw fail(400,'TERCIH_GECERSIZ','Bildirim tercihleri boolean, mesafe 100-5000 metre olmalı.');
  const c=await pool.connect();
  try{
   await c.query('BEGIN');
   const row=(await c.query(`INSERT INTO parkla_push_tercih(kullanici_id,bildirimler_acik,yakin_park_acik,mesafe_metre,dogrulama_acik)
    VALUES($1,$2,$3,$4,COALESCE($5::boolean,false)) ON CONFLICT(kullanici_id) DO UPDATE SET
    bildirimler_acik=EXCLUDED.bildirimler_acik,yakin_park_acik=EXCLUDED.yakin_park_acik,mesafe_metre=EXCLUDED.mesafe_metre,dogrulama_acik=COALESCE($5::boolean,parkla_push_tercih.dogrulama_acik)
    RETURNING bildirimler_acik,yakin_park_acik,dogrulama_acik,mesafe_metre`,
    [req.kullanici.id,bildirimler_acik,yakin_park_acik,mesafe_metre,dogrulama_acik??null])).rows[0];
   if(!row.bildirimler_acik||(!row.yakin_park_acik&&!row.dogrulama_acik))await c.query('DELETE FROM parkla_push_konum WHERE kullanici_id=$1',[req.kullanici.id]);
   await c.query('COMMIT');res.json(row);
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }));
 app.put('/api/bildirimler/konum',auth,handle(async(req,res)=>{
  await finalParkla.appCheck(req);
  const p=await finalParkla.inside(pool,finalParkla.fresh(req.body)), token=req.body.fcm_token;
  if(typeof token!=='string'||token.length<20||token.length>4096)throw fail(400,'TOKEN_GECERSIZ','FCM cihaz tokenı gerekli.');
  const c=await pool.connect();
  try{
   await c.query('BEGIN');
   const pref=(await c.query('SELECT * FROM parkla_push_tercih WHERE kullanici_id=$1 FOR UPDATE',[req.kullanici.id])).rows[0];
   if(!pref?.bildirimler_acik||(!pref.yakin_park_acik&&!pref.dogrulama_acik))throw fail(409,'BILDIRIM_KAPALI','Yakındaki park veya doğrulama bildirimlerini etkinleştirin.');
   const device=(await c.query('SELECT id FROM kullanici_cihaz_tokenlari WHERE kullanici_id=$1 AND fcm_token=$2 AND aktif=true FOR UPDATE',[req.kullanici.id,token])).rows[0];
   if(!device)throw fail(404,'CIHAZ_YOK','Cihazı önce kaydedin.');
   await c.query(`INSERT INTO parkla_push_konum(cihaz_id,kullanici_id,konum,guncelleme) VALUES($1,$2,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,$5::timestamptz)
    ON CONFLICT(cihaz_id) DO UPDATE SET kullanici_id=EXCLUDED.kullanici_id,konum=EXCLUDED.konum,guncelleme=EXCLUDED.guncelleme`,[device.id,req.kullanici.id,p.lng,p.lat,req.body.location_at]);
   await c.query('COMMIT');res.json({kaydedildi:true,expires_in:Math.min(600,Math.max(0,Math.floor((Date.parse(req.body.location_at)+600000-Date.now())/1000)))});
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }));
 app.delete('/api/bildirimler/konum',auth,handle(async(req,res)=>{
  await pool.query(`DELETE FROM parkla_push_konum l USING kullanici_cihaz_tokenlari c
    WHERE c.id=l.cihaz_id AND c.kullanici_id=$1 AND l.kullanici_id=$1 AND c.fcm_token=$2`,[req.kullanici.id,req.body?.fcm_token||'']);
  res.json({silindi:true});
 }));
 const run=()=>ready().then(()=>drain(pool,messaging,firebaseReady)).catch(e=>console.error('PARKLA_PUSH_CRON',e.code||e.name));
 cron.schedule('* * * * *',run);
 return {run};
}

module.exports={migrate,enqueue,drain,register};
