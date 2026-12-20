const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getAppCheck } = require('firebase-admin/app-check');

const boundary = JSON.parse(fs.readFileSync(path.join(__dirname, 'istanbul.geojson'), 'utf8'));
const zone = 'Europe/Istanbul';

function problem(status, kod, hata) {
    const e = new Error(hata);
    e.parkHttpStatus = status;
    e.parkYaniti = { kod, hata };
    return e;
}

function point(body = {}) {
    const read = x => {
        if (typeof x !== 'number' && (typeof x !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(x.trim()))) return NaN;
        return Number(x);
    };
    const lat = read(body.enlem ?? body.latitude ?? body.lat);
    const lng = read(body.boylam ?? body.longitude ?? body.lng);
    if ([body.enlem,body.latitude,body.lat].some(x=>x!==undefined && read(x)!==lat) || [body.boylam,body.longitude,body.lng].some(x=>x!==undefined && read(x)!==lng)) throw problem(400,'KONUM_UYUSMAZLIGI','Birbiriyle uyuşmayan koordinatlar gönderildi.');
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        throw problem(400, 'KONUM_GEREKLI', 'Konum iznini açın ve geçerli GPS koordinatları gönderin.');
    }
    return { lat, lng };
}

function meters(a, b) {
    const r = Math.PI / 180;
    const h = Math.sin((a.lat - b.lat)*r/2)**2 + Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin((a.lng-b.lng)*r/2)**2;
    return 6371000 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function fresh(body, now = Date.now()) {
    const value = body.location_at;
    const date = typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
    const accuracy = typeof body.accuracy === 'number' || (typeof body.accuracy === 'string' && /^\d+(?:\.\d+)?$/.test(body.accuracy)) ? Number(body.accuracy) : NaN;
    if (!Number.isFinite(date) || Math.abs(now - date) > 120000 || !Number.isFinite(accuracy) || accuracy <= 0 || accuracy > 50) {
        throw problem(400, 'GUNCEL_GPS_GEREKLI', 'Son 2 dakika içinde alınmış, doğruluğu 50 metre veya daha iyi GPS bilgisi gerekli.');
    }
    if (!(body.is_mocked === false || body.is_mocked === 'false')) {
        throw problem(403, 'SAHTE_KONUM', 'Sahte veya doğrulanmamış konum kabul edilmez.');
    }
    return {...point(body),accuracy};
}

function imageInfo(buf) {
    if (buf.length < 16) throw problem(400,'FOTOGRAF_GECERSIZ','Fotoğraf dosyası geçersiz.');
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[buf.length-2] === 0xff && buf[buf.length-1] === 0xd9) return 'image/jpeg';
    if (buf.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
    if (buf.toString('ascii',0,4) === 'RIFF' && buf.toString('ascii',8,12) === 'WEBP') return 'image/webp';
    throw problem(400,'FOTOGRAF_GECERSIZ','Geçerli JPEG, PNG veya WEBP dosyası gerekli.');
}

function exifCheck(buf, p, captured) {
    if (buf[0] !== 255 || buf[1] !== 216) return;
    let i=2;
    while(i+4 < buf.length && buf[i]===255) {
        const marker=buf[i+1];
        if(marker===0xda || marker===0xd9) break;
        const len=buf.readUInt16BE(i+2);
        if(len<2 || i+2+len>buf.length) break;
        if(marker===225 && buf.toString('ascii',i+4,i+10)==='Exif\0\0') {
            try {
                const b=buf.subarray(i+10,i+2+len);
                const le=b.toString('ascii',0,2)==='II';
                const u16=o=>le?b.readUInt16LE(o):b.readUInt16BE(o);
                const u32=o=>le?b.readUInt32LE(o):b.readUInt32BE(o);
                if(u16(2)!==42) throw new Error('TIFF');
                function entries(off) {
                    const m=new Map(), n=u16(off);
                    if(n>512) throw new Error('IFD');
                    for(let j=0;j<n;j++){const x=off+2+j*12;m.set(u16(x),{type:u16(x+2),count:u32(x+4),x:x+8});}
                    return m;
                }
                function ascii(e){if(!e||e.type!==2||e.count>100)return null;const off=e.count<=4?e.x:u32(e.x);return b.toString('ascii',off,off+e.count).replace(/\0/g,'');}
                function rationals(e){if(!e||e.type!==5||e.count!==3)return null;const off=u32(e.x);return [0,8,16].map(x=>u32(off+x)/u32(off+x+4));}
                const root=entries(u32(4)), ex=root.get(34665), gp=root.get(34853);
                if(ex){
                    const f=entries(u32(ex.x)), time=ascii(f.get(36867)), offset=ascii(f.get(36881))||'+03:00';
                    if(time && /^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(time) && /^[+-]\d{2}:\d{2}$/.test(offset)){
                        const t=Date.parse(time.slice(0,10).replace(/:/g,'-')+'T'+time.slice(11)+offset);
                        if(!Number.isFinite(t)||Math.abs(t-captured)>120000) throw problem(400,'FOTOGRAF_ZAMANI','Fotoğraf EXIF zamanı güncel çekimle uyuşmuyor.');
                    }
                }
                if(gp){
                    const g=entries(u32(gp.x)), l=rationals(g.get(2)), n=rationals(g.get(4)), ns=ascii(g.get(1)), ew=ascii(g.get(3));
                    if(l&&n&&['N','S'].includes(ns)&&['E','W'].includes(ew)){
                        const cv=a=>a[0]+a[1]/60+a[2]/3600;
                        const pos={lat:cv(l)*(ns==='S'?-1:1),lng:cv(n)*(ew==='W'?-1:1)};
                        if(!Number.isFinite(pos.lat)||!Number.isFinite(pos.lng)||meters(p,pos)>100) throw problem(400,'FOTOGRAF_KONUMU','Fotoğraf EXIF konumu GPS ile uyuşmuyor.');
                    }
                }
            } catch(e) { if(e.parkHttpStatus)throw e; throw problem(400,'EXIF_GECERSIZ','Fotoğraf EXIF bilgisi okunamadı.'); }
            return;
        }
        i+=2+len;
    }
}

const ddl = `
CREATE TABLE IF NOT EXISTS parkla_il_siniri (id integer PRIMARY KEY CHECK(id=34), geom geometry(MultiPolygon,4326) NOT NULL);
CREATE TABLE IF NOT EXISTS parkla_cekis_izinleri (
 id uuid PRIMARY KEY, kullanici_id bigint NOT NULL REFERENCES kullanicilar(id) ON DELETE CASCADE,
 enlem double precision NOT NULL, boylam double precision NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, used_at timestamptz
);
CREATE TABLE IF NOT EXISTS parkla_bildirimler (
 id bigserial PRIMARY KEY, kullanici_id bigint NOT NULL REFERENCES kullanicilar(id) ON DELETE CASCADE,
 park_id bigint NOT NULL, capture_id uuid UNIQUE, photo_hash text UNIQUE,
 islem text NOT NULL, durum text NOT NULL, accepted_at timestamptz NOT NULL DEFAULT now(),
 legacy_key text UNIQUE, xp integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS parkla_bildirim_kullanici ON parkla_bildirimler(kullanici_id,accepted_at);
CREATE TABLE IF NOT EXISTS parkla_lider_degisimi (
 id bigserial PRIMARY KEY, donem text NOT NULL CHECK(donem IN ('haftalik','aylik','tum_zamanlar')),
 kullanici_id bigint, baslangic timestamptz NOT NULL, bitis timestamptz
);
CREATE INDEX IF NOT EXISTS parkla_lider_donem_zaman ON parkla_lider_degisimi(donem,baslangic,bitis);
CREATE UNIQUE INDEX IF NOT EXISTS parkla_lider_acik ON parkla_lider_degisimi(donem) WHERE bitis IS NULL;
CREATE TABLE IF NOT EXISTS parkla_donemler (
 donem text PRIMARY KEY, sonraki_baslangic timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS parkla_donem_sonuclari (
 donem text NOT NULL, baslangic timestamptz NOT NULL, bitis timestamptz NOT NULL,
 kullanici_id bigint, skor bigint, PRIMARY KEY(donem,baslangic)
);
CREATE TABLE IF NOT EXISTS parkla_oduller (
 id bigserial PRIMARY KEY, kullanici_id bigint NOT NULL REFERENCES kullanicilar(id) ON DELETE CASCADE,
 donem text NOT NULL, tur text NOT NULL, donem_baslangic timestamptz NOT NULL, donem_bitis timestamptz NOT NULL,
 kazanma_tarihi timestamptz NOT NULL, tanimlanma_tarihi timestamptz NOT NULL DEFAULT now(),
 aktiflesme_tarihi timestamptz, son_kullanim_tarihi timestamptz NOT NULL,
 toplam_hak integer NOT NULL CHECK(toplam_hak>0), kalan_hak integer NOT NULL CHECK(kalan_hak>=0 AND kalan_hak<=toplam_hak),
 durum text NOT NULL CHECK(durum IN ('beklemede','aktif','kullanildi','suresi_doldu')),
 UNIQUE(donem,donem_baslangic,tur)
);
CREATE TABLE IF NOT EXISTS parkla_odul_kullanim (
 id bigserial PRIMARY KEY, odul_id bigint NOT NULL REFERENCES parkla_oduller(id) ON DELETE CASCADE,
 referans text NOT NULL UNIQUE, used_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE kullanicilar ADD COLUMN IF NOT EXISTS parkla_eposta_kod_amac text;
ALTER TABLE kullanicilar ADD COLUMN IF NOT EXISTS telefon_gercek_dogrulama_tarihi timestamptz;
ALTER TABLE kullanicilar ADD COLUMN IF NOT EXISTS telefon_demo_dogrulandi boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS parkla_eposta_degisim (
 kullanici_id bigint PRIMARY KEY REFERENCES kullanicilar(id) ON DELETE CASCADE, nonce uuid NOT NULL, yeni_email text NOT NULL, kod_hash text NOT NULL, expires_at timestamptz NOT NULL, attempts integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS parkla_sms (
 kullanici_id bigint PRIMARY KEY REFERENCES kullanicilar(id) ON DELETE CASCADE,
 telefon text NOT NULL, provider_sid text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, attempts int NOT NULL DEFAULT 0, used_at timestamptz
);
CREATE TABLE IF NOT EXISTS parkla_sms_gonderimler (
 id bigserial PRIMARY KEY, kullanici_id bigint NOT NULL, telefon text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS parkla_sms_gonderim_idx ON parkla_sms_gonderimler(created_at,kullanici_id,telefon);
`;

const leaderFunction = `
CREATE OR REPLACE FUNCTION parkla_lider_takip() RETURNS void LANGUAGE plpgsql AS $$
DECLARE d text; lider bigint; eski bigint; acik_id bigint; t timestamptz; eski_baslangic timestamptz; yeni_donem timestamptz; kapanis timestamptz;
BEGIN
 PERFORM pg_advisory_xact_lock(7130616);
 t := clock_timestamp();
 FOREACH d IN ARRAY ARRAY['haftalik','aylik','tum_zamanlar'] LOOP
  lider := NULL; yeni_donem := NULL;
  IF d='tum_zamanlar' THEN
   SELECT id INTO lider FROM kullanicilar WHERE COALESCE(toplam_puan,0)>0 ORDER BY toplam_puan DESC,id LIMIT 1;
  ELSE
   yeni_donem := date_trunc(CASE WHEN d='haftalik' THEN 'week' ELSE 'month' END,t AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul';
   SELECT k.id INTO lider FROM kullanicilar k JOIN puan_gecmisi p ON p.kullanici_id=k.id
   WHERE p.olusturma_tarihi >= (date_trunc(CASE WHEN d='haftalik' THEN 'week' ELSE 'month' END,t AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul')
   AND p.olusturma_tarihi<=t GROUP BY k.id HAVING SUM(p.kazanilan_puan)>0 ORDER BY SUM(p.kazanilan_puan) DESC,k.id LIMIT 1;
  END IF;
  SELECT id,kullanici_id,baslangic INTO acik_id,eski,eski_baslangic FROM parkla_lider_degisimi WHERE donem=d AND bitis IS NULL;
  IF acik_id IS NULL OR eski IS DISTINCT FROM lider OR (yeni_donem IS NOT NULL AND eski_baslangic<yeni_donem) THEN
   kapanis := t;
   IF yeni_donem IS NOT NULL AND eski_baslangic<yeni_donem THEN
    kapanis := (date_trunc(CASE WHEN d='haftalik' THEN 'week' ELSE 'month' END,eski_baslangic AT TIME ZONE 'Europe/Istanbul') + CASE WHEN d='haftalik' THEN interval '1 week' ELSE interval '1 month' END) AT TIME ZONE 'Europe/Istanbul';
   END IF;
   UPDATE parkla_lider_degisimi SET bitis=kapanis WHERE id=acik_id;
   INSERT INTO parkla_lider_degisimi(donem,kullanici_id,baslangic) VALUES(d,lider,t);
  END IF;
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION parkla_lider_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM parkla_lider_takip(); RETURN NULL; END $$;
DROP TRIGGER IF EXISTS parkla_lider_update ON kullanicilar;
CREATE TRIGGER parkla_lider_update AFTER INSERT OR DELETE OR UPDATE OF toplam_puan ON kullanicilar FOR EACH STATEMENT EXECUTE FUNCTION parkla_lider_trigger();
`;

async function migrate(pool) {
    const c=await pool.connect();
    try {
        await c.query('BEGIN');
        await c.query('SELECT pg_advisory_xact_lock(7130617)');
        await c.query(ddl);
        await c.query("ALTER TABLE park_noktalari ADD COLUMN IF NOT EXISTS parkla_fiziksel_id bigint, ADD COLUMN IF NOT EXISTS parkla_gps_accuracy double precision");
        await c.query(`INSERT INTO parkla_il_siniri(id,geom) VALUES(34,ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($1),4326)),3))) ON CONFLICT(id) DO NOTHING`, [JSON.stringify(boundary)]);
        await c.query(`INSERT INTO parkla_bildirimler(kullanici_id,park_id,islem,durum,accepted_at,legacy_key)
            SELECT p.bildiren_kullanici_id,p.id,'eski_kayit',COALESCE(p.durum,'bilinmiyor'),p.olusturulma_tarihi,'legacy:'||p.id
            FROM park_noktalari p JOIN kullanicilar k ON k.id=p.bildiren_kullanici_id
            WHERE p.ai_onayli_mi=true AND NOT EXISTS(SELECT 1 FROM parkla_bildirimler b WHERE b.park_id=p.id)
            ON CONFLICT(legacy_key) DO NOTHING`);
        await c.query(`INSERT INTO parkla_donemler VALUES
          ('haftalik',date_trunc('week',now() AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul'),
          ('aylik',date_trunc('month',now() AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul'),
          ('tum_zamanlar',clock_timestamp()) ON CONFLICT DO NOTHING`);
        await c.query(leaderFunction);
        await c.query('SELECT parkla_lider_takip()');
        await c.query('COMMIT');
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}

async function inside(db,p) {
    const r=await db.query('SELECT ST_Covers(geom,ST_SetSRID(ST_MakePoint($1,$2),4326)) AS ok FROM parkla_il_siniri WHERE id=34',[p.lng,p.lat]);
    if(!r.rows.length)throw problem(503,'SINIR_HAZIR_DEGIL','İstanbul sınır verisi hazır değil.');
    if(!r.rows[0].ok)throw problem(403,'ISTANBUL_DISI','PARKLA şu anda yalnızca İstanbul il sınırlarında kullanılabilir.');
    return p;
}

async function appCheck(req) {
    if(process.env.PARKLA_APP_CHECK_REQUIRED==='false') {
        if(process.env.NODE_ENV==='production' || Boolean(process.env.RENDER)) throw problem(503,'APP_CHECK_GEREKLI','Canlı ortamda App Check kapatılamaz.');
        return;
    }
    const token=req.get('X-Firebase-AppCheck');
    if(!token)throw problem(401,'APP_CHECK_GEREKLI','Uygulama güvenlik doğrulaması gerekli.');
    try{await getAppCheck().verifyToken(token);}catch{throw problem(403,'APP_CHECK_GECERSIZ','Uygulama doğrulanamadı.');}
}

function reply(res,e) {
    if(e.parkHttpStatus)return res.status(e.parkHttpStatus).json(e.parkYaniti);
    console.error('PARKLA_FINAL', e.code||e.name);
    return res.status(503).json({kod:'SERVIS_HATASI',hata:'İşlem şu anda tamamlanamadı.'});
}

function uuid(s){return typeof s==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);}

async function captureData(db,req) {
    const p=fresh(req.body);
    await inside(db,p);
    if(!req.file || req.body.fotograf_url)throw problem(400,'YENI_FOTOGRAF_GEREKLI','Yeni kamera fotoğrafı dosya olarak yüklenmeli. fotograf_url kabul edilmez.');
    const id=req.body.capture_id;
    if(!uuid(id))throw problem(400,'CEKIM_IZNI_GEREKLI','Önce kamera çekim izni alın.');
    const captured=typeof req.body.captured_at==='string' && /(?:Z|[+-]\d\d:\d\d)$/.test(req.body.captured_at)?Date.parse(req.body.captured_at):NaN;
    const q=await db.query('SELECT * FROM parkla_cekis_izinleri WHERE id=$1 AND kullanici_id=$2 AND used_at IS NULL AND expires_at>now()',[id,req.kullanici.id]);
    const row=q.rows[0];
    if(!row || !Number.isFinite(captured) || captured < +new Date(row.created_at)-5000 || captured>Date.now()+5000 || Date.now()-captured>180000 || meters(p,{lat:row.enlem,lng:row.boylam})>50)throw problem(409,'CEKIM_IZNI_GECERSIZ','Çekim izni geçersiz, kullanılmış, süresi dolmuş veya konum uyuşmuyor.');
    const buf=fs.readFileSync(req.file.path), mime=imageInfo(buf);
    exifCheck(buf,p,captured);
    const hash=crypto.createHash('sha256').update(buf).digest('hex');
    if((await db.query('SELECT 1 FROM parkla_bildirimler WHERE photo_hash=$1',[hash])).rowCount)throw problem(409,'FOTOGRAF_TEKRAR','Bu fotoğraf daha önce bildirildi.');
    return {id,hash,captured,mime,p};
}

async function beginCapture(db, user, data) {
    const r=await db.query(`UPDATE parkla_cekis_izinleri SET used_at=clock_timestamp()
      WHERE id=$1 AND kullanici_id=$2 AND used_at IS NULL AND expires_at>clock_timestamp() RETURNING id`,[data.id,user]);
    if(!r.rowCount)throw problem(409,'CEKIM_IZNI_GECERSIZ','Çekim izni kullanılmış veya süresi dolmuş.');
    if((await db.query('SELECT 1 FROM parkla_bildirimler WHERE photo_hash=$1',[data.hash])).rowCount)throw problem(409,'FOTOGRAF_TEKRAR','Bu fotoğraf daha önce bildirildi.');
}

async function accepted(db,user,park,data,operation,xp) {
    await db.query(`INSERT INTO parkla_bildirimler(kullanici_id,park_id,capture_id,photo_hash,islem,durum,xp)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[user,park.id,data.id,data.hash,operation,park.durum,xp]);
}

const rewardKinds={
 haftalik:[['ISPARK_YUZDE_5',1,'7 days']],
 aylik:[['ISPARK_UCRETSIZ',1,'1 month'],['ISPARK_YUZDE_10',2,'1 month']],
 tum_zamanlar:[['ISPARK_UCRETSIZ',30,'1 year']]
};

async function finalize(pool){
    const c=await pool.connect();
    try{
        await c.query('BEGIN');
        await c.query('SELECT pg_advisory_xact_lock(7130616)');
        await c.query('SELECT parkla_lider_takip()');
        const periods=(await c.query('SELECT * FROM parkla_donemler FOR UPDATE')).rows;
        for(const r of periods){
            const interval={haftalik:'1 week',aylik:'1 month',tum_zamanlar:'1 year'}[r.donem];
            let start=r.sonraki_baslangic;
            for(let n=0;n<120;n++){
                const t=(await c.query(`SELECT (($1::timestamptz AT TIME ZONE 'Europe/Istanbul')+$2::interval) AT TIME ZONE 'Europe/Istanbul' AS finish,
                    clock_timestamp() AS current_at`,[start,interval])).rows[0];
                if(t.finish>t.current_at)break;
                const winner=r.donem==='tum_zamanlar'?
                    (await c.query(`SELECT h.kullanici_id, floor(sum(extract(epoch FROM (LEAST(COALESCE(h.bitis,$2),$2)-GREATEST(h.baslangic,$1)))))::bigint AS skor
                     FROM parkla_lider_degisimi h JOIN kullanicilar k ON k.id=h.kullanici_id
                     WHERE h.donem='tum_zamanlar' AND h.baslangic<$2 AND COALESCE(h.bitis,$2)>$1
                     GROUP BY h.kullanici_id ORDER BY skor DESC,h.kullanici_id LIMIT 1`,[start,t.finish])).rows[0]:
                    (await c.query(`SELECT p.kullanici_id,SUM(p.kazanilan_puan)::bigint AS skor FROM puan_gecmisi p
                      JOIN kullanicilar k ON k.id=p.kullanici_id WHERE p.olusturma_tarihi >= $1 AND p.olusturma_tarihi < $2
                      GROUP BY p.kullanici_id HAVING SUM(p.kazanilan_puan)>0 ORDER BY skor DESC,p.kullanici_id LIMIT 1`,[start,t.finish])).rows[0];
                const result=await c.query(`INSERT INTO parkla_donem_sonuclari(donem,baslangic,bitis,kullanici_id,skor)
                    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING donem`,[r.donem,start,t.finish,winner?.kullanici_id??null,winner?.skor??null]);
                if(result.rowCount&&winner&&Number(winner.skor)>0){
                    for(const [type,count,valid] of rewardKinds[r.donem]){
                        await c.query(`INSERT INTO parkla_oduller(kullanici_id,donem,tur,donem_baslangic,donem_bitis,kazanma_tarihi,son_kullanim_tarihi,toplam_hak,kalan_hak,durum)
                          VALUES($1,$2,$3,$4,$5,$5,((now() AT TIME ZONE 'Europe/Istanbul')+$6::interval) AT TIME ZONE 'Europe/Istanbul',$7,$7,'beklemede') ON CONFLICT DO NOTHING`,
                          [winner.kullanici_id,r.donem,type,start,t.finish,valid,count]);
                    }
                }
                start=t.finish;
                await c.query('UPDATE parkla_donemler SET sonraki_baslangic=$2 WHERE donem=$1',[r.donem,start]);
            }
        }
        await c.query("UPDATE parkla_oduller SET durum='suresi_doldu' WHERE durum IN ('aktif','beklemede') AND son_kullanim_tarihi<=now()");
        await c.query("DELETE FROM parkla_cekis_izinleri WHERE expires_at < now()-interval '1 day' AND used_at IS NULL");
        await c.query("DELETE FROM parkla_sms_gonderimler WHERE created_at<now()-interval '2 days'");
        await c.query('COMMIT');
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}

async function useReward(pool,id,ref){
    const c=await pool.connect();
    try{
        await c.query('BEGIN');
        const reward=(await c.query('SELECT * FROM parkla_oduller WHERE id=$1 FOR UPDATE',[id])).rows[0];
        if(!reward)throw problem(404,'ODUL_YOK','Ödül bulunamadı.');
        const used=(await c.query('SELECT odul_id FROM parkla_odul_kullanim WHERE referans=$1',[ref])).rows[0];
        if(used){
            if(String(used.odul_id)!==String(id))throw problem(409,'REFERANS_CAKISMASI','Kullanım referansı daha önce kullanılmış.');
            await c.query('COMMIT');return reward;
        }
        const updated=(await c.query(`UPDATE parkla_oduller SET kalan_hak=kalan_hak-1,
            durum=CASE WHEN kalan_hak=1 THEN 'kullanildi' ELSE 'aktif' END
            WHERE id=$1 AND durum='aktif' AND kalan_hak>0 AND son_kullanim_tarihi>now() RETURNING *`,[id])).rows[0];
        if(!updated)throw problem(409,'ODUL_KULLANILAMAZ','Ödül aktif değil, süresi dolmuş veya hakkı kalmamış.');
        await c.query('INSERT INTO parkla_odul_kullanim(odul_id,referans) VALUES($1,$2)',[id,ref]);
        await c.query('COMMIT');return updated;
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}

function normalizePhone(raw){
    if(typeof raw!=='string'||!/^\+?[0-9 ()-]+$/.test(raw))throw problem(400,'TELEFON_GECERSIZ','Geçerli telefon numarası gönderin.');
    let p=raw.replace(/[^\d+]/g,'');
    if(/^05\d{9}$/.test(p))p='+90'+p.slice(1);
    if(/^5\d{9}$/.test(p))p='+90'+p;
    if(/^90\d{10}$/.test(p))p='+'+p;
    if(!/^\+[1-9]\d{9,14}$/.test(p))throw problem(400,'TELEFON_GECERSIZ','Telefon numarasını ülke koduyla gönderin.');
    return p;
}

function demoSmsEnabled(){return /^\d{4,10}$/.test(String(process.env.TEST_SMS_CODE||''));}

async function verifyApi(axios,resource,data){
    const sid=process.env.TWILIO_VERIFY_SERVICE_SID, username=process.env.TWILIO_ACCOUNT_SID,password=process.env.TWILIO_AUTH_TOKEN;
    if(!sid||!username||!password)throw problem(503,'SMS_HAZIR_DEGIL','SMS doğrulama servisi henüz yapılandırılmadı.');
    try{return (await axios.post('https://verify.twilio.com/v2/Services/'+sid+'/'+resource,new URLSearchParams(data).toString(),{auth:{username,password},headers:{'Content-Type':'application/x-www-form-urlencoded'},timeout:12000})).data;}
    catch(e){if([400,404,429].includes(e.response?.status))throw problem(400,'SMS_DOGRULAMA_HATASI','SMS isteği veya kod geçersiz, süresi dolmuş ya da deneme sınırına ulaşıldı.');throw problem(503,'SMS_SERVIS_HATASI','SMS servisine ulaşılamadı.');}
}

function register({app,pool,ready,auth,limit,axios,cron,firebaseReady}){
    const handle=fn=>async(req,res)=>{try{await ready();await fn(req,res);}catch(e){reply(res,e);}};
    const gps=()=>async(req,res,next)=>{try{await ready();await appCheck(req);req.parklaGPS=await inside(pool,fresh({...req.query,...req.body}));next();}catch(e){reply(res,e);}};
    app.post('/api/park/cekim-izni',auth,limit,handle(async(req,res)=>{
        await appCheck(req);const p=await inside(pool,fresh(req.body));
        const id=crypto.randomUUID();
        const row=(await pool.query(`INSERT INTO parkla_cekis_izinleri(id,kullanici_id,enlem,boylam,expires_at)
          VALUES($1,$2,$3,$4,clock_timestamp()+interval '5 minutes') RETURNING id,created_at,expires_at`,[id,req.kullanici.id,p.lat,p.lng])).rows[0];
        res.status(201).json({capture_id:row.id,created_at:row.created_at,expires_at:row.expires_at});
    }));
    app.get('/api/konum/dogrula',gps(),(req,res)=>res.json({istanbul_icinde:true}));
    app.get('/api/sistem/durum',handle(async(req,res)=>{
        res.json({backend:true,veritabani:true,firebase_sdk:firebaseReady(),sms_demo_modu:demoSmsEnabled(),sms_yapilandirildi:demoSmsEnabled()||Boolean(process.env.TWILIO_VERIFY_SERVICE_SID&&process.env.TWILIO_ACCOUNT_SID&&process.env.TWILIO_AUTH_TOKEN),ispark_odul_entegrasyonu:false});
    }));
    const ranking=period=>handle(async(req,res)=>{
        const isWeek=period==='week', column=isWeek?'haftalik_puan':'aylik_puan';
        const {rows}=await pool.query(`SELECT k.id,k.ad_soyad,k.profil_fotografi_url,k.rozet,SUM(p.kazanilan_puan)::int AS ${column}
          FROM puan_gecmisi p JOIN kullanicilar k ON k.id=p.kullanici_id
          WHERE p.olusturma_tarihi >= (date_trunc($1,now() AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul')
          GROUP BY k.id ORDER BY ${column} DESC,k.id LIMIT 10`,[period]);
        res.json(rows);
    });
    app.get('/api/liderlik-tablosu/haftalik',ranking('week'));
    app.get('/api/liderlik-tablosu/gecmis',handle(async(req,res)=>{
        const {rows}=await pool.query(`SELECT donem,kullanici_id,baslangic,bitis,
          floor(extract(epoch FROM (COALESCE(bitis,now())-baslangic)))::bigint AS sure_saniye
          FROM parkla_lider_degisimi WHERE kullanici_id IS NOT NULL ORDER BY baslangic DESC LIMIT 100`);
        res.json(rows);
    }));
    app.get('/api/liderlik-tablosu/kazananlar',handle(async(req,res)=>{
        res.json((await pool.query('SELECT * FROM parkla_donem_sonuclari ORDER BY bitis DESC LIMIT 100')).rows);
    }));
    app.get(['/api/hesap/oduller','/api/hesap/odullerim'],auth,handle(async(req,res)=>{
        const status=req.query.durum;
        if(status&&!['beklemede','aktif','kullanildi','suresi_doldu'].includes(status))throw problem(400,'DURUM_GECERSIZ','Geçersiz ödül durumu.');
        const {rows}=await pool.query(`WITH r AS (SELECT id,id AS odul_id,kullanici_id,donem,tur,donem_baslangic,donem_bitis,kazanma_tarihi,tanimlanma_tarihi,aktiflesme_tarihi,son_kullanim_tarihi,toplam_hak,kalan_hak,toplam_hak-kalan_hak AS kullanilan_hak,
          CASE tur WHEN 'ISPARK_YUZDE_5' THEN 5 WHEN 'ISPARK_YUZDE_10' THEN 10 ELSE 0 END AS indirim_orani,
          (tur='ISPARK_UCRETSIZ') AS ucretsiz_park, (durum='aktif' AND son_kullanim_tarihi>now() AND kalan_hak>0) AS kullanilabilir,
          CASE WHEN durum IN ('aktif','beklemede') AND son_kullanim_tarihi<=now() THEN 'suresi_doldu' ELSE durum END AS durum,
          CASE donem WHEN 'haftalik' THEN 'Haftanın Birincisi' WHEN 'aylik' THEN 'Ayın Birincisi' ELSE 'Tüm Zamanların Birincisi' END AS baslik
          FROM parkla_oduller WHERE kullanici_id=$1) SELECT * FROM r WHERE ($2::text IS NULL OR durum=$2) ORDER BY tanimlanma_tarihi DESC,id DESC`,[req.kullanici.id,status||null]);
        res.json(rows);
    }));
    app.get('/api/hesap/oduller/:id/kullanimlar',auth,handle(async(req,res)=>{
        if(!/^\d+$/.test(req.params.id))throw problem(400,'ODUL_GECERSIZ','Ödül ID geçersiz.');
        res.json((await pool.query(`SELECT u.id,u.used_at FROM parkla_odul_kullanim u JOIN parkla_oduller o ON o.id=u.odul_id WHERE o.kullanici_id=$1 AND o.id=$2 ORDER BY u.used_at DESC`,[req.kullanici.id,req.params.id])).rows);
    }));
    app.post('/api/auth/sms-gonder',auth,limit,handle(async(req,res)=>{
        await appCheck(req);const phone=normalizePhone(req.body.telefon),id=req.kullanici.id,c=await pool.connect();
        try{
            await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(7130618)');
            const recently=(await c.query(`SELECT count(*) FILTER(WHERE created_at>now()-interval '1 minute') AS recent,count(*) AS total
              FROM parkla_sms_gonderimler WHERE (kullanici_id=$1 OR telefon=$2) AND created_at>now()-interval '1 day'`,[id,phone])).rows[0];
            if(Number(recently.recent)>0||Number(recently.total)>=5)throw problem(429,'SMS_LIMIT','SMS gönderim sınırına ulaşıldı.');
            if((await c.query('SELECT 1 FROM parkla_sms WHERE telefon=$1 AND kullanici_id<>$2 AND used_at IS NULL AND expires_at>now()',[phone,id])).rowCount)throw problem(409,'SMS_BEKLEMEDE','Telefon için bekleyen doğrulama mevcut.');
            const demo=demoSmsEnabled();
            const v=demo?{status:'pending',sid:'demo:'+crypto.randomUUID()}:await verifyApi(axios,'Verifications',{To:phone,Channel:'sms'});
            if(v.status!=='pending'||!v.sid)throw problem(503,'SMS_GONDERILEMEDI','SMS gönderilemedi.');
            await c.query(`INSERT INTO parkla_sms(kullanici_id,telefon,provider_sid,expires_at)
              VALUES($1,$2,$3,now()+interval '5 minutes') ON CONFLICT(kullanici_id) DO UPDATE SET telefon=EXCLUDED.telefon,provider_sid=EXCLUDED.provider_sid,created_at=now(),expires_at=EXCLUDED.expires_at,attempts=0,used_at=NULL`,[id,phone,v.sid]);
            await c.query('INSERT INTO parkla_sms_gonderimler(kullanici_id,telefon) VALUES($1,$2)',[id,phone]);
            await c.query('COMMIT');res.json({mesaj:demo?'Demo doğrulama oturumu hazır. Gerçek SMS gönderilmedi.':'SMS doğrulama kodu gönderildi.',telefon:phone,expires_in:300,test_modu:demo});
        }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
    }));
    app.post('/api/auth/sms-dogrula',auth,limit,handle(async(req,res)=>{
        await appCheck(req);const id=req.kullanici.id,kod=String(req.body.kod||''),c=await pool.connect();
        if(!/^\d{4,10}$/.test(kod)){c.release();throw problem(400,'SMS_KOD_GECERSIZ','Geçerli doğrulama kodu gönderin.');}
        try{
            await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(7130618)');
            const row=(await c.query('SELECT * FROM parkla_sms WHERE kullanici_id=$1 AND used_at IS NULL AND expires_at>now() AND attempts<5 FOR UPDATE',[id])).rows[0];
            if(!row||(req.body.telefon&&normalizePhone(req.body.telefon)!==row.telefon))throw problem(400,'SMS_OTURUM_GECERSIZ','SMS doğrulamasını yeniden başlatın.');
            await c.query('UPDATE parkla_sms SET attempts=attempts+1 WHERE kullanici_id=$1',[id]);
            const demo=row.provider_sid.startsWith('demo:');
            let v;try{
                if(demo){
                    if(!demoSmsEnabled())throw problem(400,'SMS_DEMO_KAPALI','Demo modu kapalı.');
                    const expected=Buffer.from(String(process.env.TEST_SMS_CODE)),candidate=Buffer.from(kod);
                    v={status:expected.length===candidate.length&&crypto.timingSafeEqual(expected,candidate)?'approved':'pending'};
                }else{
                    if(demoSmsEnabled())throw problem(400,'SMS_OTURUM_GECERSIZ','Demo doğrulamasını yeniden başlatın.');
                    v=await verifyApi(axios,'VerificationCheck',{VerificationSid:row.provider_sid,Code:kod});
                }
            }catch(e){await c.query('COMMIT');throw e;}
            if(v.status!=='approved'){await c.query('COMMIT');throw problem(400,'SMS_KOD_GECERSIZ','Doğrulama kodu hatalı.');}
            await c.query('UPDATE parkla_sms SET used_at=clock_timestamp() WHERE kullanici_id=$1',[id]);
            const sql=demo?
                `UPDATE kullanicilar SET telefon=$1,telefon_demo_dogrulandi=true,
                 telefon_dogrulandi=CASE WHEN telefon=$1 AND telefon_gercek_dogrulama_tarihi IS NOT NULL THEN telefon_dogrulandi ELSE false END,
                 telefon_gercek_dogrulama_tarihi=CASE WHEN telefon=$1 THEN telefon_gercek_dogrulama_tarihi ELSE NULL END
                 WHERE id=$2 RETURNING id,ad_soyad,email,telefon,telefon_dogrulandi,telefon_gercek_dogrulama_tarihi,telefon_demo_dogrulandi`:
                `UPDATE kullanicilar SET telefon=$1,telefon_dogrulandi=true,telefon_gercek_dogrulama_tarihi=now(),telefon_demo_dogrulandi=false
                 WHERE id=$2 RETURNING id,ad_soyad,email,telefon,telefon_dogrulandi,telefon_gercek_dogrulama_tarihi,telefon_demo_dogrulandi`;
            const u=(await c.query(sql,[row.telefon,id])).rows[0];
            if(!u)throw problem(401,'HESAP_YOK','Kullanıcı bulunamadı.');
            await c.query('COMMIT');res.json({mesaj:demo?'Demo doğrulaması tamamlandı. Gerçek telefon doğrulanmadı.':'Telefon numaranız başarıyla doğrulandı!',test_modu:demo,gercek_dogrulama:!demo,kullanici:u});
        }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
    }));
    cron.schedule('* * * * *',()=>ready().then(()=>finalize(pool)).catch(e=>console.error('PARKLA_LIDER_CRON',e.code||e.name)),{timezone:zone});
    return {gps,ranking};
}

module.exports={migrate,inside,appCheck,point,fresh,meters,imageInfo,exifCheck,captureData,beginCapture,accepted,register,finalize,useReward,problem,reply,rewardKinds,normalizePhone};
