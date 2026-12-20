const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const crypto = require('crypto');
require('dotenv').config();
const cron = require('node-cron');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const fs = require('fs');
const nodemailer = require('nodemailer');
const rateLimit = require('express-rate-limit');
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const finalParkla = require('./parkla-final');
const parklaPush = require('./parkla-push');
const parklaVerify = require('./parkla-verify');

let firebaseHazir = false;

try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

        if (getApps().length === 0) {
            initializeApp({
                credential: cert(serviceAccount)
            });
        }

        firebaseHazir = true;
        console.log('Firebase Admin SDK başarıyla başlatıldı!');
    } else {
        console.log('Firebase ortam değişkeni bulunamadı.');
    }
} catch (err) {
    console.error('Firebase başlatma hatası:', err.message);
}

const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const AI_BASE_URL = (process.env.AI_SERVICE_URL || 'https://parkla-ai.onrender.com').replace(/\/$/, '');
const AI_TIMEOUT_MS = 60000;

const AYNI_NOKTA_YARICAP_METRE = 6;
const AYNI_KULLANICI_TEKRAR_DAKIKA = 10;
const AKTIF_NOKTA_DAKIKA = 15;

const ROZET_TANIMLARI_VARSAYILAN = [
    { kod: 'YENI_SURUCU', rozet_adi: 'Yeni Sürücü', min_puan: 0, odul_xp: 0, ek_odul: 'Başlangıç profil unvanı', odul_aciklama: 'Profilde Yeni Sürücü unvanı', sira: 1 },
    { kod: 'AKTIF_KASIF', rozet_adi: 'Aktif Kaşif', min_puan: 50, odul_xp: 15, ek_odul: 'Kaşif profil etiketi', odul_aciklama: '+15 XP ve Kaşif profil etiketi', sira: 2 },
    { kod: 'MAHALLE_REHBERI', rozet_adi: 'Mahalle Rehberi', min_puan: 200, odul_xp: 30, ek_odul: 'Rehber profil etiketi', odul_aciklama: '+30 XP ve Rehber profil etiketi', sira: 3 },
    { kod: 'PARK_USTASI', rozet_adi: 'Park Ustası', min_puan: 500, odul_xp: 50, ek_odul: 'Park Ustası unvanı', odul_aciklama: '+50 XP ve Park Ustası unvanı', sira: 4 }
];

const GOREV_TANIMLARI_VARSAYILAN = [
    { kod: 'GUNLUK_PARK_BILDIR_1', baslik: 'Günün İlk Park Bildirimi', aciklama: 'Bugün 1 yeni park noktası bildir.', donem: 'gunluk', olay_tipi: 'park_ekle', hedef_sayi: 1, odul_xp: 10, ek_odul: null, sira: 1 },
    { kod: 'GUNLUK_OYLAMA_2', baslik: 'Topluluk Doğrulayıcı', aciklama: 'Bugün 2 farklı park noktasına oy ver.', donem: 'gunluk', olay_tipi: 'park_oyla', hedef_sayi: 2, odul_xp: 10, ek_odul: null, sira: 2 },
    { kod: 'GUNLUK_GUNCELLEME_1', baslik: 'Anlık Durum Güncelle', aciklama: 'Bugün başka bir kullanıcının park noktasının durumunu yeni fotoğrafla güncelle.', donem: 'gunluk', olay_tipi: 'park_guncelle', hedef_sayi: 1, odul_xp: 10, ek_odul: null, sira: 3 },
    { kod: 'HAFTALIK_PARK_BILDIR_5', baslik: 'Haftanın Kaşifi', aciklama: 'Bu hafta 5 yeni park noktası bildir.', donem: 'haftalik', olay_tipi: 'park_ekle', hedef_sayi: 5, odul_xp: 40, ek_odul: 'Haftanın Kaşifi etiketi', sira: 4 },
    { kod: 'HAFTALIK_AI_ONAY_3', baslik: 'AI Onaylı Uzman', aciklama: 'Bu hafta 3 AI doğrulamalı park bildirimi yap.', donem: 'haftalik', olay_tipi: 'park_ai_onay', hedef_sayi: 3, odul_xp: 35, ek_odul: 'Doğrulanmış Katkıcı etiketi', sira: 5 },
    { kod: 'HAFTALIK_OYLAMA_5', baslik: 'Mahalle Gözcüsü', aciklama: 'Bu hafta toplam 5 park oylaması yap.', donem: 'haftalik', olay_tipi: 'park_oyla', hedef_sayi: 5, odul_xp: 25, ek_odul: null, sira: 6 }
];

if (!fs.existsSync('uploads')) {
    fs.mkdirSync('uploads');
}

function hataKaydet(baglam, err, ekBilgi = {}) {
    console.error(JSON.stringify({
        zaman: new Date().toISOString(),
        baglam,
        mesaj: err?.message || String(err),
        kod: err?.code || null,
        ...ekBilgi
    }));
}

function koordinatSayiyaCevir(deger) {
    if (deger === undefined || deger === null || String(deger).trim() === '') {
        return NaN;
    }
    const temiz = String(deger).trim().replace(',', '.');
    const sayi = Number(temiz);
    return Number.isFinite(sayi) ? sayi : NaN;
}

function koordinatGecerliMi(enlem, boylam) {
    return (
        Number.isFinite(enlem) &&
        Number.isFinite(boylam) &&
        enlem >= -90 &&
        enlem <= 90 &&
        boylam >= -180 &&
        boylam <= 180
    );
}

function istanbulDonemBilgisi(donem, tarih = new Date()) {
    const parcalar = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Istanbul',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(tarih);

    const yil = parseInt(parcalar.find(p => p.type === 'year').value, 10);
    const ay = parseInt(parcalar.find(p => p.type === 'month').value, 10);
    const gun = parseInt(parcalar.find(p => p.type === 'day').value, 10);

    if (donem === 'haftalik') {
        const gecici = new Date(Date.UTC(yil, ay - 1, gun));
        const haftaGunu = gecici.getUTCDay() || 7;
        const persembe = new Date(gecici.getTime());
        persembe.setUTCDate(gecici.getUTCDate() + 4 - haftaGunu);
        const yilBasi = new Date(Date.UTC(persembe.getUTCFullYear(), 0, 1));
        const haftaNo = Math.ceil((((persembe - yilBasi) / 86400000) + 1) / 7);
        const isoYil = persembe.getUTCFullYear();
        const gelecekPazartesi = new Date(Date.UTC(yil, ay - 1, gun + (8 - haftaGunu), 0, 0, 0) - 3 * 3600 * 1000);
        return {
            anahtar: `${isoYil}-W${String(haftaNo).padStart(2, '0')}`,
            bitis: gelecekPazartesi.toISOString()
        };
    }

    const yarinGece = new Date(Date.UTC(yil, ay - 1, gun + 1, 0, 0, 0) - 3 * 3600 * 1000);
    return {
        anahtar: `${yil}-${String(ay).padStart(2, '0')}-${String(gun).padStart(2, '0')}`,
        bitis: yarinGece.toISOString()
    };
}

function bonusMesajiOlustur(odulSonuc) {
    const parcalar = [];
    if (odulSonuc?.gorev_bonus_xp > 0) parcalar.push(`görev bonusu +${odulSonuc.gorev_bonus_xp} XP`);
    if (odulSonuc?.rozet_bonus_xp > 0) parcalar.push(`rozet bonusu +${odulSonuc.rozet_bonus_xp} XP`);
    return parcalar.length > 0 ? ` (${parcalar.join(', ')})` : '';
}

const genelLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 150,
    standardHeaders: true,
    legacyHeaders: false,
    message: { hata: 'Çok fazla istek gönderdiniz, lütfen biraz bekleyin.' }
});

const hassasIslemLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: { hata: 'Çok fazla deneme yaptınız, lütfen 15 dakika sonra tekrar deneyin.' }
});

app.use('/api/', genelLimit);

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: true },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
});

pool.on('error', (err) => {
    hataKaydet('NEON_POOL_HATASI', err);
});

let dbHazirPromise = null;

async function veritabaniHazirla() {
    try {
        await pool.query('ALTER TABLE kullanicilar ADD COLUMN IF NOT EXISTS telefon_dogrulandi BOOLEAN DEFAULT FALSE;');
    } catch (alterErr) {
        hataKaydet('TABLO_GUNCELLEME_TELEFON', alterErr);
    }

    try {
        await pool.query('ALTER TABLE otoparklar ADD COLUMN IF NOT EXISTS guncellenme_tarihi TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;');
    } catch (alterErr) {
        hataKaydet('TABLO_GUNCELLEME_OTOPARKLAR', alterErr);
    }

    await pool.query(`
        CREATE TABLE IF NOT EXISTS rozet_tanimlari (
            kod VARCHAR(64) PRIMARY KEY,
            rozet_adi VARCHAR(100) UNIQUE NOT NULL,
            min_puan INT NOT NULL DEFAULT 0,
            odul_xp INT NOT NULL DEFAULT 0,
            ek_odul TEXT,
            odul_aciklama TEXT,
            aktif BOOLEAN NOT NULL DEFAULT TRUE,
            sira INT NOT NULL DEFAULT 0
        );
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS gorev_tanimlari (
            kod VARCHAR(64) PRIMARY KEY,
            baslik VARCHAR(120) NOT NULL,
            aciklama TEXT NOT NULL,
            donem VARCHAR(16) NOT NULL CHECK (donem IN ('gunluk', 'haftalik')),
            olay_tipi VARCHAR(64) NOT NULL,
            hedef_sayi INT NOT NULL CHECK (hedef_sayi > 0),
            odul_xp INT NOT NULL DEFAULT 0,
            ek_odul TEXT,
            aktif BOOLEAN NOT NULL DEFAULT TRUE,
            sira INT NOT NULL DEFAULT 0
        );
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS kullanici_gorev_ilerleme (
            id SERIAL PRIMARY KEY,
            kullanici_id BIGINT NOT NULL,
            gorev_kodu VARCHAR(64) NOT NULL REFERENCES gorev_tanimlari(kod) ON DELETE CASCADE,
            donem_anahtari VARCHAR(32) NOT NULL,
            mevcut_sayi INT NOT NULL DEFAULT 0,
            tamamlandi_mi BOOLEAN NOT NULL DEFAULT FALSE,
            odul_verildi_mi BOOLEAN NOT NULL DEFAULT FALSE,
            tamamlanma_tarihi TIMESTAMPTZ,
            odul_tarihi TIMESTAMPTZ,
            guncellenme_tarihi TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (kullanici_id, gorev_kodu, donem_anahtari)
        );
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_kgi_kullanici_donem
        ON kullanici_gorev_ilerleme (kullanici_id, donem_anahtari);
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS kullanici_cihaz_tokenlari (
            id BIGSERIAL PRIMARY KEY,
            kullanici_id BIGINT NOT NULL REFERENCES kullanicilar(id) ON DELETE CASCADE,
            fcm_token TEXT NOT NULL UNIQUE,
            platform VARCHAR(20) NOT NULL DEFAULT 'android',
            aktif BOOLEAN NOT NULL DEFAULT TRUE,
            olusturma_tarihi TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            guncellenme_tarihi TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_cihaz_token_kullanici
        ON kullanici_cihaz_tokenlari (kullanici_id, aktif);
    `);

    for (const r of ROZET_TANIMLARI_VARSAYILAN) {
        await pool.query(
            `INSERT INTO rozet_tanimlari (kod, rozet_adi, min_puan, odul_xp, ek_odul, odul_aciklama, sira)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (kod) DO NOTHING`,
            [r.kod, r.rozet_adi, r.min_puan, r.odul_xp, r.ek_odul, r.odul_aciklama, r.sira]
        );
    }

    for (const g of GOREV_TANIMLARI_VARSAYILAN) {
        await pool.query(
            `INSERT INTO gorev_tanimlari (kod, baslik, aciklama, donem, olay_tipi, hedef_sayi, odul_xp, ek_odul, sira)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (kod) DO NOTHING`,
            [g.kod, g.baslik, g.aciklama, g.donem, g.olay_tipi, g.hedef_sayi, g.odul_xp, g.ek_odul, g.sira]
        );
    }
    await pool.query("ALTER TABLE kullanicilar ADD COLUMN IF NOT EXISTS parkla_firebase_uid text; CREATE UNIQUE INDEX IF NOT EXISTS idx_parkla_firebase_uid ON kullanicilar(parkla_firebase_uid) WHERE parkla_firebase_uid IS NOT NULL;");
    await finalParkla.migrate(pool);
    await parklaPush.migrate(pool);
    await parklaVerify.migrate(pool);
}

function dbHazirBekle() {
    if (!dbHazirPromise) {
        dbHazirPromise = veritabaniHazirla().catch((err) => {
            dbHazirPromise = null;
            hataKaydet('VERITABANI_HAZIRLAMA', err);
            throw err;
        });
    }
    return dbHazirPromise;
}

pool.query('SELECT PostGIS_Version();', async (err, res) => {
    if (err) {
        hataKaydet('NEON_ILK_BAGLANTI', err);
    } else {
        console.log('Bulut Veritabanına (Neon) Başarıyla Bağlanıldı!');
        console.log('Aktif PostGIS Sürümü:', res.rows[0].postgis_version);
        await dbHazirBekle().catch(() => {});
    }
});

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});

const izinliResimTurleri = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];

const upload = multer({
    dest: 'uploads/',
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (izinliResimTurleri.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Sadece JPG, PNG veya WEBP formatında resim yüklenebilir!'), false);
        }
    }
});

function geciciDosyaSil(dosyaYolu) {
    if (!dosyaYolu) return;
    try {
        if (fs.existsSync(dosyaYolu)) fs.unlinkSync(dosyaYolu);
    } catch (err) {
        hataKaydet('GECICI_DOSYA_SILME', err, { dosyaYolu });
    }
}

const mailGonderici = process.env.EMAIL_USER && process.env.EMAIL_PASS
    ? nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 10000,
        auth: {
            user: process.env.EMAIL_USER,
            pass: process.env.EMAIL_PASS
        }
    })
    : null;

async function epostaKoduGonder(aliciEmail, konu, kod) {
    if (process.env.BREVO_API_KEY) {
        try {
            await axios.post(
                'https://api.brevo.com/v3/smtp/email',
                {
                    sender: { name: 'PARKLA', email: process.env.EMAIL_USER || 'noreply@parkla.app' },
                    to: [{ email: aliciEmail }],
                    subject: konu,
                    textContent: `PARKLA doğrulama kodunuz: ${kod}\nBu kod 15 dakika boyunca geçerlidir.`
                },
                {
                    headers: {
                        'api-key': process.env.BREVO_API_KEY,
                        'Content-Type': 'application/json'
                    },
                    timeout: 8000
                }
            );
            return true;
        } catch (brevoErr) {
            hataKaydet('BREVO_MAIL_HATASI', brevoErr, { aliciEmail });
        }
    }

    if (!mailGonderici) {
        console.error('E-posta sağlayıcısı yapılandırılmamış.');
        return false;
    }

    try {
        await mailGonderici.sendMail({
            from: `"PARKLA" <${process.env.EMAIL_USER}>`,
            to: aliciEmail,
            subject: konu,
            text: `PARKLA doğrulama kodunuz: ${kod}\nBu kod 15 dakika boyunca geçerlidir.`
        });
        return true;
    } catch (mailErr) {
        hataKaydet('SMTP_MAIL_GONDERIM_HATASI', mailErr, { aliciEmail });
        console.error('SMTP ile doğrulama kodu gönderilemedi.');
        return false;
    }
}

function tokenDogrula(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ hata: 'Erişim reddedildi. Token gerekli.' });

    jwt.verify(token, process.env.JWT_SECRET, (err, kullanici) => {
        if (err || !kullanici?.id || kullanici.amac) return res.status(403).json({ hata: 'Geçersiz veya süresi dolmuş token.' });
        req.kullanici = kullanici;
        next();
    });
}

// ================= ELA AI MİKROSERVİS YARDIMCILARI =================

function fcmTokenGecerliMi(token) {
    return typeof token === 'string' &&
        token.length >= 20 &&
        token.length <= 4096 &&
        !/\s/.test(token);
}

async function kullaniciyaBildirimGonder(kullaniciId, baslik, mesaj, veri = {}) {
    if (!firebaseHazir || !kullaniciId) return;

    try {
        await dbHazirBekle();

        const sonuc = await pool.query(
            `SELECT id, fcm_token, guncellenme_tarihi::text AS kayit_surumu
             FROM kullanici_cihaz_tokenlari
             WHERE kullanici_id = $1 AND aktif = TRUE
               AND NOT EXISTS (SELECT 1 FROM parkla_push_tercih t WHERE t.kullanici_id=$1 AND t.bildirimler_acik=false)
             ORDER BY id`,
            [kullaniciId]
        );

        const data = Object.fromEntries(
            Object.entries(veri)
                .filter(([, deger]) => deger !== null && deger !== undefined)
                .map(([anahtar, deger]) => [anahtar, String(deger)])
        );

        for (let i = 0; i < sonuc.rows.length; i += 500) {
            const cihazlar = sonuc.rows.slice(i, i + 500);
            let yanit;

            try {
                yanit = await getMessaging().sendEachForMulticast({
                    tokens: cihazlar.map(c => c.fcm_token),
                    notification: {
                        title: baslik,
                        body: mesaj
                    },
                    data,
                    android: {
                        priority: 'high',
                        ttl: 3600000
                    },
                    apns: {
                        headers: {
                            'apns-priority': '10',
                            'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600)
                        },
                        payload: {
                            aps: {
                                sound: 'default'
                            }
                        }
                    }
                });
            } catch (err) {
                hataKaydet('FCM_GONDERIM', new Error(err.code || 'Bildirim gönderilemedi.'), { kullaniciId });
                continue;
            }

            for (let j = 0; j < yanit.responses.length; j++) {
                const cevap = yanit.responses[j];

                if (cevap.success) continue;

                const kod = cevap.error?.code;

                if (
                    kod === 'messaging/registration-token-not-registered' ||
                    kod === 'messaging/invalid-registration-token'
                ) {
                    await pool.query(
                        `DELETE FROM kullanici_cihaz_tokenlari
                         WHERE id = $1 AND kullanici_id = $2
                           AND guncellenme_tarihi = $3::timestamptz`,
                        [
                            cihazlar[j].id,
                            kullaniciId,
                            cihazlar[j].kayit_surumu
                        ]
                    );
                } else {
                    hataKaydet('FCM_CIHAZ_GONDERIM', new Error(kod || 'Bildirim gönderilemedi.'), { kullaniciId });
                }
            }
        }
    } catch (err) {
        hataKaydet('FCM_BILDIRIM', new Error(err.code || 'Bildirim işlemi başarısız.'), { kullaniciId });
    }
}

function kazanimBildirimiGonder(kullaniciId, temelXp, gorevSonuc, rozetSonuc, olayTipleri = []) {
    if (!firebaseHazir) return;

    try {
        const gorevler = gorevSonuc?.tamamlanan_gorevler || [];
        const rozetler = (rozetSonuc?.yeni_rozetler || []).filter(
            r => r.kod !== 'YENI_SURUCU' || Number(r.kazanilan_xp) > 0
        );

        const toplamXp =
            Number(temelXp || 0) +
            Number(gorevSonuc?.gorev_bonus_xp || 0) +
            Number(rozetSonuc?.kazanilan_bonus_xp || 0);

        if (toplamXp <= 0 && gorevler.length === 0 && rozetler.length === 0) return;

        let baslik = 'PARKLA - Yeni kazanım';
        const parcalar = [];

        if (olayTipleri.includes('park_ekle') && temelXp > 0) {
            baslik = 'Park bildirimin kaydedildi';
        } else if (olayTipleri.includes('park_guncelle') && temelXp > 0) {
            baslik = 'Park durumu güncellendi';
        } else if (olayTipleri.includes('park_oyla') && temelXp > 0) {
            baslik = 'Oyun kaydedildi';
        }

        if (toplamXp > 0) {
            parcalar.push(`+${toplamXp} XP kazandın!`);
        }

        if (gorevler.length > 0) {
            parcalar.push(`Tamamlanan görev: ${gorevler.map(g => g.baslik).join(', ')}.`);
        }

        if (rozetler.length > 0) {
            parcalar.push(`Rozet: ${rozetler.map(r => r.rozet_adi).join(', ')}.`);
        }

        if (gorevler.length > 0 || rozetler.length > 0) {
            baslik = 'Tebrikler! Yeni kazanımların var';
        }

        void kullaniciyaBildirimGonder(
            kullaniciId,
            baslik,
            parcalar.join(' ').slice(0, 350),
            {
                tip: 'kazanim',
                ekran: 'kazanimlar',
                kazanilan_xp: toplamXp,
                gorev_kodlari: gorevler.map(g => g.kod).join(','),
                rozet_kodlari: rozetler.map(r => r.kod).join(',')
            }
        );
    } catch (err) {
        hataKaydet('FCM_KAZANIM', new Error(err.code || 'Bildirim hazırlanamadı.'), { kullaniciId });
    }
}

app.post('/api/bildirimler/token', tokenDogrula, async (req, res) => {
    const kullaniciId = req.kullanici.id;
    const { fcm_token, platform, eski_fcm_token } = req.body || {};

    const temizPlatform = typeof platform === 'string'
        ? platform.trim().toLowerCase()
        : '';

    if (!fcmTokenGecerliMi(fcm_token) ||
        !['android', 'ios', 'web'].includes(temizPlatform)) {
        return res.status(400).json({
            hata: 'Geçerli fcm_token ve platform zorunludur.'
        });
    }

    if (eski_fcm_token != null && !fcmTokenGecerliMi(eski_fcm_token)) {
        return res.status(400).json({
            hata: 'eski_fcm_token geçersiz.'
        });
    }

    let client;

    try {
        await dbHazirBekle();
        client = await pool.connect();
        await client.query('BEGIN');

        await client.query(
            `INSERT INTO kullanici_cihaz_tokenlari
                (kullanici_id, fcm_token, platform, aktif)
             VALUES ($1, $2, $3, TRUE)
             ON CONFLICT (fcm_token) DO UPDATE SET
                kullanici_id = EXCLUDED.kullanici_id,
                platform = EXCLUDED.platform,
                aktif = TRUE,
                guncellenme_tarihi = CURRENT_TIMESTAMP`,
            [kullaniciId, fcm_token, temizPlatform]
        );

        if (eski_fcm_token && eski_fcm_token !== fcm_token) {
            await client.query(
                `DELETE FROM kullanici_cihaz_tokenlari
                 WHERE kullanici_id = $1 AND fcm_token = $2`,
                [kullaniciId, eski_fcm_token]
            );
        }

        await client.query('COMMIT');

        return res.json({
            mesaj: 'Bildirim cihazı kaydedildi.',
            kaydedildi: true
        });
    } catch (err) {
        if (client) {
            await client.query('ROLLBACK').catch(() => {});
        }

        hataKaydet('FCM_TOKEN_KAYIT', new Error(err.code || 'Cihaz kaydedilemedi.'), { kullaniciId });

        if (err.code === '23503') {
            return res.status(404).json({
                hata: 'Kullanıcı bulunamadı.'
            });
        }

        return res.status(500).json({
            hata: 'Bildirim cihazı kaydedilemedi.'
        });
    } finally {
        if (client) client.release();
    }
});

app.delete('/api/bildirimler/token', tokenDogrula, async (req, res) => {
    const kullaniciId = req.kullanici.id;
    const { fcm_token } = req.body || {};

    if (!fcmTokenGecerliMi(fcm_token)) {
        return res.status(400).json({
            hata: 'Geçerli fcm_token zorunludur.'
        });
    }

    try {
        await dbHazirBekle();

        await pool.query(
            `DELETE FROM kullanici_cihaz_tokenlari
             WHERE kullanici_id = $1 AND fcm_token = $2`,
            [kullaniciId, fcm_token]
        );

        return res.json({
            mesaj: 'Bildirim cihazı kaldırıldı.',
            silindi: true
        });
    } catch (err) {
        hataKaydet('FCM_TOKEN_SIL', new Error(err.code || 'Cihaz kaldırılamadı.'), { kullaniciId });

        return res.status(500).json({
            hata: 'Bildirim cihazı kaldırılamadı.'
        });
    }
});

async function aiDosyaGonder(endpoint, buffer, dosyaAdi = 'image.jpg', mimeType = 'image/jpeg', ekAlanlar = {}) {
    const controller = new AbortController();
    const zamanlayici = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);

    try {
        const formData = new FormData();
        const blob = new Blob([buffer], { type: mimeType });
        formData.append('file', blob, dosyaAdi);

        for (const [anahtar, deger] of Object.entries(ekAlanlar)) {
            if (deger !== undefined && deger !== null) {
                formData.append(anahtar, String(deger));
            }
        }

        const yanit = await fetch(`${AI_BASE_URL}${endpoint}`, {
            method: 'POST',
            body: formData,
            signal: controller.signal
        });

        const veri = await yanit.json().catch(() => ({}));
        if (!yanit.ok) {
            throw new Error(`AI servisi HTTP ${yanit.status}: ${JSON.stringify(veri)}`);
        }
        return veri;
    } finally {
        clearTimeout(zamanlayici);
    }
}

async function aiJsonGonder(endpoint, govde) {
    const yanit = await axios.post(`${AI_BASE_URL}${endpoint}`, govde, {
        headers: { 'Content-Type': 'application/json' },
        timeout: AI_TIMEOUT_MS
    });
    return yanit.data;
}

async function kullaniciItibariGuncelle(kullaniciId) {
    try {
        const [kullaniciRes, istatistikRes] = await Promise.all([
            pool.query('SELECT id, ehliyet_dogrulandi FROM kullanicilar WHERE id = $1', [kullaniciId]),
            pool.query(
                `SELECT 
                    COUNT(*)::INT AS toplam_bildirim,
                    COUNT(*) FILTER (WHERE ai_onayli_mi = TRUE OR guncel_guven_skoru >= 70)::INT AS dogru_bildirim,
                    COUNT(*) FILTER (WHERE durum = 'reddedildi')::INT AS sahte_bildirim
                 FROM park_noktalari
                 WHERE bildiren_kullanici_id = $1`,
                [kullaniciId]
            )
        ]);

        if (kullaniciRes.rows.length === 0) return null;
        const k = kullaniciRes.rows[0];
        const st = istatistikRes.rows[0];

        const aiYanit = await aiJsonGonder('/evaluate-user-reputation', {
            user_id: String(kullaniciId),
            total_reports: st.toplam_bildirim || 0,
            verified_accurate_reports: st.dogru_bildirim || 0,
            flagged_fake_reports: st.sahte_bildirim || 0,
            consecutive_fake_streak: 0,
            is_license_verified: Boolean(k.ehliyet_dogrulandi)
        });

        const hamSkor = aiYanit?.trust_score ?? aiYanit?.reputation_score ?? aiYanit?.score;
        if (typeof hamSkor === 'number') {
            const yuzdelikSkor = hamSkor <= 1 ? Math.round(hamSkor * 100) : Math.round(hamSkor);
            const sinirliSkor = Math.max(0, Math.min(100, yuzdelikSkor));
            await pool.query(
                'UPDATE kullanicilar SET guvenilirlik_puani = $1 WHERE id = $2',
                [sinirliSkor, kullaniciId]
            );
        }
        return aiYanit;
    } catch (err) {
        hataKaydet('AI_KULLANICI_ITIBAR', err, { kullaniciId });
        return null;
    }
}

// ================= PUAN, GÖREV & ROZET ÖDÜL SİSTEMİ =================

async function gorevIlerlemeGuncelle(client, kullaniciId, olayTipleri = [], miktar = 1) {
    if (!Array.isArray(olayTipleri) || olayTipleri.length === 0) {
        return { tamamlanan_gorevler: [], gorev_bonus_xp: 0 };
    }

    const gorevRes = await client.query(
        `SELECT kod, baslik, aciklama, donem, olay_tipi, hedef_sayi, odul_xp, ek_odul
         FROM gorev_tanimlari
         WHERE aktif = TRUE AND olay_tipi = ANY($1::text[])
         ORDER BY donem ASC, sira ASC, kod ASC`,
        [olayTipleri]
    );

    const tamamlananGorevler = [];
    let gorevBonusXp = 0;

    for (const gorev of gorevRes.rows) {
        const donem = istanbulDonemBilgisi(gorev.donem);

        await client.query(
            `INSERT INTO kullanici_gorev_ilerleme (kullanici_id, gorev_kodu, donem_anahtari, mevcut_sayi)
             VALUES ($1, $2, $3, 0)
             ON CONFLICT (kullanici_id, gorev_kodu, donem_anahtari) DO NOTHING`,
            [kullaniciId, gorev.kod, donem.anahtar]
        );

        const ilerlemeRes = await client.query(
            `SELECT * FROM kullanici_gorev_ilerleme
             WHERE kullanici_id = $1 AND gorev_kodu = $2 AND donem_anahtari = $3
             FOR UPDATE`,
            [kullaniciId, gorev.kod, donem.anahtar]
        );

        const satir = ilerlemeRes.rows[0];
        if (satir.tamamlandi_mi && satir.odul_verildi_mi) {
            continue;
        }

        const hedef = Number(gorev.hedef_sayi);
        const yeniSayi = satir.tamamlandi_mi
            ? Number(satir.mevcut_sayi)
            : Math.min(hedef, Number(satir.mevcut_sayi) + miktar);
        const yeniTamamlandi = Boolean(satir.tamamlandi_mi || yeniSayi >= hedef);
        let odulVerildi = Boolean(satir.odul_verildi_mi);
        let buGorevXp = 0;

        if (yeniTamamlandi && !odulVerildi) {
            const anahtar = `GOREV_ODUL_${gorev.kod}_${donem.anahtar}`;
            const odulVarMi = await client.query(
                'SELECT id FROM puan_gecmisi WHERE kullanici_id = $1 AND POSITION($2 IN aciklama) > 0',
                [kullaniciId, `[${anahtar}]`]
            );

            if (odulVarMi.rows.length === 0 && Number(gorev.odul_xp) > 0) {
                await client.query(
                    'INSERT INTO puan_gecmisi (kullanici_id, kazanilan_puan, aciklama, olusturma_tarihi) VALUES ($1, $2, $3, clock_timestamp())',
                    [kullaniciId, Number(gorev.odul_xp), `${gorev.baslik} görevi ödülü [${anahtar}]`]
                );
                await client.query(
                    'UPDATE kullanicilar SET toplam_puan = COALESCE(toplam_puan, 0) + $1 WHERE id = $2',
                    [Number(gorev.odul_xp), kullaniciId]
                );
                buGorevXp = Number(gorev.odul_xp);
                gorevBonusXp += buGorevXp;
            }

            odulVerildi = true;
            tamamlananGorevler.push({
                kod: gorev.kod,
                baslik: gorev.baslik,
                donem: gorev.donem,
                donem_anahtari: donem.anahtar,
                kazanilan_xp: buGorevXp,
                ek_odul: gorev.ek_odul || null
            });
        }

        await client.query(
            `UPDATE kullanici_gorev_ilerleme
             SET mevcut_sayi = $1,
                 tamamlandi_mi = $2,
                 odul_verildi_mi = $3,
                 tamamlanma_tarihi = CASE WHEN $2 AND tamamlanma_tarihi IS NULL THEN CURRENT_TIMESTAMP ELSE tamamlanma_tarihi END,
                 odul_tarihi = CASE WHEN $3 AND odul_tarihi IS NULL THEN CURRENT_TIMESTAMP ELSE odul_tarihi END,
                 guncellenme_tarihi = CURRENT_TIMESTAMP
             WHERE id = $4`,
            [yeniSayi, yeniTamamlandi, odulVerildi, satir.id]
        );
    }

    return {
        tamamlanan_gorevler: tamamlananGorevler,
        gorev_bonus_xp: gorevBonusXp
    };
}

async function rozetKontrolEtVeOdulVer(client, kullaniciId) {
    const puanRes = await client.query(
        'SELECT COALESCE(toplam_puan, 0)::INT AS toplam_puan FROM kullanicilar WHERE id = $1 FOR UPDATE',
        [kullaniciId]
    );
    if (puanRes.rows.length === 0) {
        return {
            toplam_puan: 0,
            en_yuksek_rozet: 'Yeni Sürücü',
            yeni_rozetler: [],
            kazanilan_bonus_xp: 0,
            rozet_tanimlari: []
        };
    }

    const rozetTanimRes = await client.query(
        `SELECT kod, rozet_adi, min_puan, odul_xp, ek_odul, odul_aciklama, sira
         FROM rozet_tanimlari
         WHERE aktif = TRUE
         ORDER BY min_puan ASC, sira ASC`
    );
    const rozetTanimlari = rozetTanimRes.rows;

    let toplam = puanRes.rows[0].toplam_puan;
    const mevcutRes = await client.query(
        'SELECT rozet_adi FROM kullanici_rozetleri WHERE kullanici_id = $1',
        [kullaniciId]
    );
    const mevcutSet = new Set(mevcutRes.rows.map(r => r.rozet_adi));
    const yeniRozetler = [];
    let toplamBonusXp = 0;

    const maxTur = Math.max(1, rozetTanimlari.length);
    for (let tur = 0; tur < maxTur; tur++) {
        let degisti = false;

        for (const rozet of rozetTanimlari) {
            if (toplam < Number(rozet.min_puan)) continue;

            let buRozetYeniMi = false;
            if (!mevcutSet.has(rozet.rozet_adi)) {
                await client.query(
                    'INSERT INTO kullanici_rozetleri (kullanici_id, rozet_adi) VALUES ($1, $2)',
                    [kullaniciId, rozet.rozet_adi]
                );
                mevcutSet.add(rozet.rozet_adi);
                buRozetYeniMi = true;
            }

            let buRozetXp = 0;
            const odulXp = Number(rozet.odul_xp || 0);
            if (odulXp > 0) {
                const anahtar = `ROZET_ODUL_${rozet.kod}`;
                const odulVarMi = await client.query(
                    'SELECT id FROM puan_gecmisi WHERE kullanici_id = $1 AND POSITION($2 IN aciklama) > 0',
                    [kullaniciId, `[${anahtar}]`]
                );
                if (odulVarMi.rows.length === 0) {
                    await client.query(
                        'INSERT INTO puan_gecmisi (kullanici_id, kazanilan_puan, aciklama, olusturma_tarihi) VALUES ($1, $2, $3, clock_timestamp())',
                        [kullaniciId, odulXp, `${rozet.rozet_adi} rozeti kazanım bonusu [${anahtar}]`]
                    );
                    const guncelRes = await client.query(
                        'UPDATE kullanicilar SET toplam_puan = COALESCE(toplam_puan, 0) + $1 WHERE id = $2 RETURNING toplam_puan',
                        [odulXp, kullaniciId]
                    );
                    toplam = Number(guncelRes.rows[0].toplam_puan);
                    toplamBonusXp += odulXp;
                    buRozetXp = odulXp;
                    degisti = true;
                }
            }

            if (buRozetYeniMi || buRozetXp > 0) {
                yeniRozetler.push({
                    kod: rozet.kod,
                    rozet_adi: rozet.rozet_adi,
                    kazanilan_xp: buRozetXp,
                    ek_odul: rozet.ek_odul || null,
                    odul_aciklama: rozet.odul_aciklama || null
                });
            }
        }

        if (!degisti) break;
    }

    let enYuksekRozet = 'Yeni Sürücü';
    for (const rozet of rozetTanimlari) {
        if (toplam >= Number(rozet.min_puan)) {
            enYuksekRozet = rozet.rozet_adi;
        }
    }

    await client.query(
        'UPDATE kullanicilar SET rozet = $1 WHERE id = $2',
        [enYuksekRozet, kullaniciId]
    );

    return {
        toplam_puan: toplam,
        en_yuksek_rozet: enYuksekRozet,
        yeni_rozetler: yeniRozetler,
        kazanilan_bonus_xp: toplamBonusXp,
        rozet_tanimlari: rozetTanimlari
    };
}


function parklaNoktaBelirsiz(id) {
    return parkKayitHatasi(409,'Park noktalari ayirt edilemiyor. GPS konumunu yeniden olcun; ayni noktaysa mevcut park_id ile deneyin.','GPS_ESLESME_BELIRSIZ',id);
}
function parklaDogruluk(n) {
    return Number.isFinite(Number(n)) && Number(n)>0 && Number(n)<=50 ? Number(n) : 50;
}
function parklaMesafeKarari(d,a,b) {
    const belirsizlik=parklaDogruluk(a)+parklaDogruluk(b);
    if(!Number.isFinite(Number(d)) || d==null) return 'belirsiz';
    if(Number(d)+belirsizlik<=2) return 'ayni';
    if(Number(d)>2+belirsizlik) return 'farkli';
    return 'belirsiz';
}
async function parklaNoktaBul(db,p,parkId) {
    const q=await db.query(
        "SELECT id,bildiren_kullanici_id,durum,enlem,boylam,guncellenme_tarihi,olusturulma_tarihi,parkla_gps_accuracy,COALESCE(parkla_fiziksel_id,id) AS fiziksel_id, ST_Distance(konum,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography) AS mesafe, (durum IN ('bos','dolu') AND COALESCE(guncellenme_tarihi,olusturulma_tarihi)>now()-interval '15 minutes') AS aktif FROM park_noktalari WHERE (id::text=$3 OR COALESCE(guncellenme_tarihi,olusturulma_tarihi)>now()-interval '24 hours') AND ST_DWithin(konum,ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,102) ORDER BY mesafe,id",
        [p.lng,p.lat,parkId||'']);
    let eslesen=null;
    if(parkId) {
        eslesen=q.rows.find(x=>String(x.id)===String(parkId));
        if(!eslesen||Number(eslesen.mesafe)>6) throw parklaNoktaBelirsiz(parkId);
    } else {
        const roots=new Map();
        for(const row of q.rows)if(!roots.has(String(row.fiziksel_id)))roots.set(String(row.fiziksel_id),row);
        const olasi=[...roots.values()].filter(x=>parklaMesafeKarari(x.mesafe,p.accuracy,x.parkla_gps_accuracy)!=='farkli');
        if(olasi.length>1)throw parklaNoktaBelirsiz(null);
        if(olasi.length===1) {
            if(parklaMesafeKarari(olasi[0].mesafe,p.accuracy,olasi[0].parkla_gps_accuracy)!=='ayni')throw parklaNoktaBelirsiz(olasi[0].id);
            eslesen=olasi[0];
        }
    }
    const hedefPark=eslesen ? q.rows.find(x=>String(x.fiziksel_id)===String(eslesen.fiziksel_id)&&x.aktif)||null : null;
    return {eslesen,hedefPark};
}
async function parkXpSon24SaatVarMi(client,kullaniciId,park) {
    const q=await client.query(
        "SELECT p.id,COALESCE(p.parkla_fiziksel_id,p.id) AS fiziksel_id,p.parkla_gps_accuracy,ST_Distance(p.konum,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography) AS mesafe FROM park_noktalari p WHERE (COALESCE(p.parkla_fiziksel_id,p.id)=$4 OR ST_DWithin(p.konum,ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,102)) AND EXISTS (SELECT 1 FROM puan_gecmisi h WHERE h.kullanici_id=$1 AND h.olusturma_tarihi>clock_timestamp()-interval '24 hours' AND h.kazanilan_puan>0 AND (strpos(h.aciklama,'[PARK_EKLE_'||p.id::text||']')>0 OR strpos(h.aciklama,'[PARK_AI_'||p.id::text||']')>0 OR strpos(h.aciklama,'[PARK_GUNCELLE_'||p.id::text||'_'||$1::text||']')>0 OR strpos(h.aciklama,'[PARK_DOGRULAMA_'||p.id::text||'_'||$1::text||']')>0))",
        [kullaniciId,park.boylam,park.enlem,park.parkla_fiziksel_id||park.id]);
    if(q.rows.some(x=>String(x.fiziksel_id)===String(park.parkla_fiziksel_id||park.id)))return true;
    if(q.rows.some(x=>parklaMesafeKarari(x.mesafe,park.parkla_gps_accuracy,x.parkla_gps_accuracy)==='ayni'))return true;
    for(const x of q.rows)if(parklaMesafeKarari(x.mesafe,park.parkla_gps_accuracy,x.parkla_gps_accuracy)==='belirsiz')throw parklaNoktaBelirsiz(x.id);
    return false;
}

async function islemOdulVeGorevIsle(kullaniciId, puanIslemleri = [], gorevOlaylari = [], parkKonumu = null, hariciClient = null) {
    if (!hariciClient) await dbHazirBekle();
    const client = hariciClient || await pool.connect();

    try {
        if (!hariciClient) await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(7130616)');

        const kRes = await client.query(
            'SELECT id, COALESCE(toplam_puan, 0)::INT AS toplam_puan, rozet FROM kullanicilar WHERE id = $1 FOR UPDATE',
            [kullaniciId]
        );
        if (kRes.rows.length === 0) {
            if (hariciClient) throw finalParkla.problem(401, 'HESAP_YOK', 'Kullanıcı bulunamadı.');
            await client.query('ROLLBACK');
            return {
                eklendi: false,
                temel_xp: 0,
                gorev_bonus_xp: 0,
                rozet_bonus_xp: 0,
                toplam_kazanilan_xp: 0,
                toplam_puan: 0,
                aktif_rozet: 'Yeni Sürücü',
                yeni_rozetler: [],
                tamamlanan_gorevler: []
            };
        }

        if (parkKonumu && puanIslemleri.length && await parkXpSon24SaatVarMi(client, kullaniciId, parkKonumu)) {
            if (!hariciClient) await client.query('COMMIT');
            return {
                eklendi: false,
                temel_xp: 0,
                gorev_bonus_xp: 0,
                rozet_bonus_xp: 0,
                toplam_kazanilan_xp: 0,
                toplam_puan: kRes.rows[0].toplam_puan,
                aktif_rozet: kRes.rows[0].rozet,
                yeni_rozetler: [],
                tamamlanan_gorevler: [],
                park_xp_siniri: true
            };
        }

        let temelXp = 0;
        for (const islem of puanIslemleri) {
            const { puan, aciklama, tekilAnahtar } = islem;
            if (!puan || puan <= 0) continue;

            if (tekilAnahtar) {
                const oncekiKayit = await client.query(
                    'SELECT id FROM puan_gecmisi WHERE kullanici_id = $1 AND POSITION($2 IN aciklama) > 0',
                    [kullaniciId, `[${tekilAnahtar}]`]
                );
                if (oncekiKayit.rows.length > 0) {
                    continue;
                }
            }

            const sonAciklama = tekilAnahtar ? `${aciklama} [${tekilAnahtar}]` : aciklama;
            await client.query(
                'INSERT INTO puan_gecmisi (kullanici_id, kazanilan_puan, aciklama, olusturma_tarihi) VALUES ($1, $2, $3, clock_timestamp())',
                [kullaniciId, puan, sonAciklama]
            );
            await client.query(
                'UPDATE kullanicilar SET toplam_puan = COALESCE(toplam_puan, 0) + $1 WHERE id = $2',
                [puan, kullaniciId]
            );
            temelXp += puan;
        }

        let gorevSonuc = { tamamlanan_gorevler: [], gorev_bonus_xp: 0 };
        if (temelXp > 0 && gorevOlaylari.length > 0) {
            gorevSonuc = await gorevIlerlemeGuncelle(client, kullaniciId, gorevOlaylari, 1);
        }

        const rozetSonuc = await rozetKontrolEtVeOdulVer(client, kullaniciId);
        if (!hariciClient) await client.query('COMMIT');
        if (!hariciClient) kazanimBildirimiGonder(kullaniciId, temelXp, gorevSonuc, rozetSonuc, gorevOlaylari);

        return {
            eklendi: temelXp > 0,
            temel_xp: temelXp,
            gorev_bonus_xp: gorevSonuc.gorev_bonus_xp,
            rozet_bonus_xp: rozetSonuc.kazanilan_bonus_xp,
            toplam_kazanilan_xp: temelXp + gorevSonuc.gorev_bonus_xp + rozetSonuc.kazanilan_bonus_xp,
            toplam_puan: rozetSonuc.toplam_puan,
            aktif_rozet: rozetSonuc.en_yuksek_rozet,
            yeni_rozetler: rozetSonuc.yeni_rozetler,
            tamamlanan_gorevler: gorevSonuc.tamamlanan_gorevler,
            bildirimVerisi: { temelXp, gorevSonuc, rozetSonuc, gorevOlaylari }
        };
    } catch (err) {
        if (!hariciClient) await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        if (!hariciClient) client.release();
    }
}

async function kullaniciKazanimlariGetir(kullaniciId) {
    await dbHazirBekle();
    const [puan, tanimlar] = await Promise.all([
        pool.query('SELECT COALESCE(toplam_puan,0)::INT AS toplam_puan,rozet FROM kullanicilar WHERE id=$1',[kullaniciId]),
        pool.query('SELECT * FROM rozet_tanimlari WHERE aktif=TRUE ORDER BY min_puan,sira')
    ]);
    if(!puan.rows.length) throw finalParkla.problem(401,'HESAP_YOK','Kullanıcı bulunamadı.');
    const rozetSonuc = {toplam_puan:puan.rows[0].toplam_puan,en_yuksek_rozet:puan.rows[0].rozet||'Yeni Sürücü',yeni_rozetler:[],kazanilan_bonus_xp:0,rozet_tanimlari:tanimlar.rows};
    const gunlukDonem = istanbulDonemBilgisi('gunluk');
    const haftalikDonem = istanbulDonemBilgisi('haftalik');

    const [kullaniciRes, rozetRes, gorevTanimRes, ilerlemeRes, puanGecmisiRes] = await Promise.all([
        pool.query(
            'SELECT id, ad_soyad, COALESCE(toplam_puan, 0)::INT AS toplam_puan, rozet, guvenilirlik_puani FROM kullanicilar WHERE id = $1',
            [kullaniciId]
        ),
        pool.query(
            'SELECT id, rozet_adi, kazanilma_tarihi FROM kullanici_rozetleri WHERE kullanici_id = $1 ORDER BY kazanilma_tarihi ASC',
            [kullaniciId]
        ),
        pool.query(
            `SELECT kod, baslik, aciklama, donem, olay_tipi, hedef_sayi, odul_xp, ek_odul, sira
             FROM gorev_tanimlari
             WHERE aktif = TRUE
             ORDER BY donem ASC, sira ASC, kod ASC`
        ),
        pool.query(
            `SELECT gorev_kodu, donem_anahtari, mevcut_sayi, tamamlandi_mi, odul_verildi_mi, tamamlanma_tarihi, odul_tarihi
             FROM kullanici_gorev_ilerleme
             WHERE kullanici_id = $1 AND donem_anahtari = ANY($2::text[])`,
            [kullaniciId, [gunlukDonem.anahtar, haftalikDonem.anahtar]]
        ),
        pool.query(
            `SELECT id, kazanilan_puan, aciklama, olusturma_tarihi
             FROM puan_gecmisi
             WHERE kullanici_id = $1
             ORDER BY id DESC
             LIMIT 20`,
            [kullaniciId]
        )
    ]);

    const kullanici = kullaniciRes.rows[0] || {};
    const kazanilanMap = new Map(rozetRes.rows.map(r => [r.rozet_adi, r.kazanilma_tarihi]));

    const tumRozetler = rozetSonuc.rozet_tanimlari.map(r => {
        const odulXp = Number(r.odul_xp || 0);
        const oduller = [];
        if (odulXp > 0) oduller.push({ tur: 'xp', deger: odulXp, etiket: `+${odulXp} XP` });
        if (r.ek_odul) oduller.push({ tur: 'ozellik', deger: r.ek_odul, etiket: r.ek_odul });

        return {
            kod: r.kod,
            rozet_adi: r.rozet_adi,
            min_puan: Number(r.min_puan),
            odul_xp: odulXp,
            ek_odul: r.ek_odul || null,
            odul_aciklama: r.odul_aciklama || (odulXp > 0 ? `+${odulXp} XP` : null),
            oduller,
            kazanildi_mi: kazanilanMap.has(r.rozet_adi),
            kazanilma_tarihi: kazanilanMap.get(r.rozet_adi) || null
        };
    });

    const ilerlemeMap = new Map(
        ilerlemeRes.rows.map(i => [`${i.gorev_kodu}::${i.donem_anahtari}`, i])
    );

    const formatGorev = (g) => {
        const donem = g.donem === 'haftalik' ? haftalikDonem : gunlukDonem;
        const ilerleme = ilerlemeMap.get(`${g.kod}::${donem.anahtar}`);
        const hedefSayi = Number(g.hedef_sayi);
        const mevcutSayi = Math.min(hedefSayi, Number(ilerleme?.mevcut_sayi || 0));
        const odulXp = Number(g.odul_xp || 0);

        return {
            kod: g.kod,
            baslik: g.baslik,
            aciklama: g.aciklama,
            donem: g.donem,
            donem_anahtari: donem.anahtar,
            donem_bitis: donem.bitis,
            olay_tipi: g.olay_tipi,
            mevcut_sayi: mevcutSayi,
            hedef_sayi: hedefSayi,
            ilerleme_orani: Number((mevcutSayi / hedefSayi).toFixed(2)),
            tamamlandi_mi: Boolean(ilerleme?.tamamlandi_mi),
            odul_verildi_mi: Boolean(ilerleme?.odul_verildi_mi),
            odul_xp: odulXp,
            ek_odul: g.ek_odul || null,
            odul_aciklama: [odulXp > 0 ? `+${odulXp} XP` : null, g.ek_odul || null].filter(Boolean).join(' + '),
            tamamlanma_tarihi: ilerleme?.tamamlanma_tarihi || null,
            odul_tarihi: ilerleme?.odul_tarihi || null
        };
    };

    const tumGorevler = gorevTanimRes.rows.map(formatGorev);

    return {
        toplam_puan: rozetSonuc.toplam_puan,
        aktif_rozet: rozetSonuc.en_yuksek_rozet,
        guvenilirlik_puani: kullanici.guvenilirlik_puani ?? null,
        yeni_rozetler: rozetSonuc.yeni_rozetler,
        rozet_bonus_xp: rozetSonuc.kazanilan_bonus_xp,
        rozetler: rozetRes.rows,
        tum_rozetler: tumRozetler,
        donemler: {
            gunluk: gunlukDonem,
            haftalik: haftalikDonem
        },
        gunluk_gorevler: tumGorevler.filter(g => g.donem === 'gunluk'),
        haftalik_gorevler: tumGorevler.filter(g => g.donem === 'haftalik'),
        gorevler: tumGorevler,
        son_puan_hareketleri: puanGecmisiRes.rows
    };
}

const finalRoutes = finalParkla.register({ app, pool, ready: dbHazirBekle, auth: tokenDogrula, limit: hassasIslemLimit, axios, cron, firebaseReady: () => firebaseHazir });
const pushRoutes = parklaPush.register({app,pool,ready:dbHazirBekle,auth:tokenDogrula,cron,messaging:getMessaging,firebaseReady:()=>firebaseHazir,finalParkla});
const verifyRoutes = parklaVerify.register({app,pool,ready:dbHazirBekle,auth:tokenDogrula,cron,messaging:getMessaging,firebaseReady:()=>firebaseHazir,finalParkla});

app.get('/', (req, res) => {
    res.json({
        durum: 'Aktif',
        mesaj: 'PARKLA Akıllı Park Destek Sistemi API Çalışıyor!',
        ai_servis: AI_BASE_URL
    });
});

// ================= AUTH & DOĞRULAMA =================

app.post('/api/auth/kayit', hassasIslemLimit, async (req, res) => {
    try {
        await dbHazirBekle();
        const { ad_soyad, email, sifre, telefon, kvkk_surum } = req.body;
        if (!ad_soyad || !email || !sifre) {
            return res.status(400).json({ hata: 'Ad soyad, e-posta ve şifre zorunludur.' });
        }
        if (sifre.length < 6) {
            return res.status(400).json({ hata: 'Şifre en az 6 karakter olmalıdır.' });
        }

        const temizEmail = email.trim().toLowerCase();
        const sifre_hash = await bcrypt.hash(sifre, 10);
        const kod = crypto.randomInt(100000,1000000).toString();
        const sonGecerlilik = new Date(Date.now() + 15 * 60 * 1000);

        const sonuc = await pool.query(
            `INSERT INTO kullanicilar 
             (ad_soyad, email, sifre_hash, telefon, kvkk_onay_tarihi, kvkk_surum, dogrulama_kodu, dogrulama_kodu_son_gecerlilik, parkla_eposta_kod_amac) 
             VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, $5, $6, $7, 'kayit') 
             RETURNING id, ad_soyad, email, telefon, toplam_puan, guvenilirlik_puani, rozet, eposta_dogrulandi, telefon_dogrulandi, kvkk_onay_tarihi, kvkk_surum`,
            [ad_soyad.trim(), temizEmail, sifre_hash, telefon || null, kvkk_surum || 'v1.0', kod, sonGecerlilik]
        );

        const mailGittiMi = await epostaKoduGonder(temizEmail, 'PARKLA E-posta Doğrulama Kodu', kod);
        res.status(201).json({
            mesaj: mailGittiMi
                ? 'Kayıt başarılı! Doğrulama kodu e-postanıza gönderildi.'
                : 'Kayıt başarılı! Doğrulama kodu oluşturuldu.',
            kullanici: sonuc.rows[0]
        });
    } catch (err) {
        hataKaydet('AUTH_KAYIT', err);
        res.status(400).json({ hata: 'Kayıt başarısız (E-posta kullanımda olabilir).', detay: err.message });
    }
});

app.post('/api/auth/eposta-dogrula', hassasIslemLimit, async (req, res) => {
    try {
        await dbHazirBekle();
        const { email, kod } = req.body;
        if (!email || !kod) return res.status(400).json({ hata: 'E-posta ve kod zorunludur.' });

        const sonuc = await pool.query(
            'SELECT id, dogrulama_kodu, dogrulama_kodu_son_gecerlilik FROM kullanicilar WHERE email = $1',
            [email.trim().toLowerCase()]
        );

        if (sonuc.rows.length === 0) return res.status(404).json({ hata: 'Kullanıcı bulunamadı.' });
        const k = sonuc.rows[0];

        if (!k.dogrulama_kodu || k.dogrulama_kodu !== String(kod).trim() || new Date() > new Date(k.dogrulama_kodu_son_gecerlilik)) {
            return res.status(400).json({ hata: 'Kod hatalı veya süresi dolmuş.' });
        }

        const once=await pool.query("UPDATE kullanicilar SET eposta_dogrulandi=TRUE,dogrulama_kodu=NULL WHERE id=$1 AND dogrulama_kodu=$2 AND dogrulama_kodu_son_gecerlilik>now() AND (parkla_eposta_kod_amac='kayit' OR parkla_eposta_kod_amac IS NULL)",[k.id,String(kod).trim()]);
        if(!once.rowCount)return res.status(400).json({hata:'Kod geçersiz veya kullanılmış.'});
        res.json({ mesaj: 'E-posta başarıyla doğrulandı!' });
    } catch (err) {
        hataKaydet('AUTH_EPOSTA_DOGRULA', err);
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/auth/giris', hassasIslemLimit, async (req, res) => {
    try {
        const { email, sifre } = req.body;
        if (!email || !sifre) return res.status(400).json({ hata: 'E-posta ve şifre zorunludur.' });

        const sonuc = await pool.query('SELECT * FROM kullanicilar WHERE email = $1', [email.trim().toLowerCase()]);
        if (sonuc.rows.length === 0) return res.status(404).json({ hata: 'Kullanıcı bulunamadı.' });

        const kullanici = sonuc.rows[0];
        const sifreDogruMu = await bcrypt.compare(sifre, kullanici.sifre_hash);
        if (!sifreDogruMu) return res.status(401).json({ hata: 'Hatalı şifre!' });

        if (!kullanici.eposta_dogrulandi) {
            return res.status(403).json({
                hata: 'Giriş yapmadan önce e-posta adresinizi doğrulamanız gerekiyor.',
                eposta_dogrulandi: false,
                email: kullanici.email
            });
        }

        const token = jwt.sign({ id: kullanici.id, email: kullanici.email }, process.env.JWT_SECRET, { expiresIn: '7d' });

        res.json({
            mesaj: 'Giriş başarılı!',
            token,
            kullanici: {
                id: kullanici.id,
                ad_soyad: kullanici.ad_soyad,
                email: kullanici.email,
                telefon: kullanici.telefon,
                telefon_dogrulandi: Boolean(kullanici.telefon_dogrulandi),
                telefon_demo_dogrulandi: Boolean(kullanici.telefon_demo_dogrulandi),
                profil_fotografi_url: kullanici.profil_fotografi_url,
                toplam_puan: kullanici.toplam_puan,
                guvenilirlik_puani: kullanici.guvenilirlik_puani,
                rozet: kullanici.rozet,
                eposta_dogrulandi: kullanici.eposta_dogrulandi,
                ehliyet_dogrulandi: kullanici.ehliyet_dogrulandi
            }
        });
    } catch (err) {
        hataKaydet('AUTH_GIRIS', err);
        res.status(500).json({ hata: err.message });
    }
});

// Sadece Google ile Giriş (Apple ve Facebook kapalı)

app.post('/api/auth/oauth', hassasIslemLimit, async (req, res) => {
    let c;
    try {
        const { provider, firebase_id_token, mevcut_sifre, kvkk_surum, kvkk_onay } = req.body || {};

        if (provider !== 'google' || typeof firebase_id_token !== 'string' || !firebase_id_token || firebase_id_token.length > 16384) {
            return res.status(400).json({kod:'GOOGLE_TOKEN_GEREKLI', hata:'Google girisinden alinan Firebase ID tokeni gerekli.'});
        }

        if (!firebaseHazir) {
            return res.status(503).json({hata:'Firebase hazir degil.'});
        }

        let claims;

        try {
            claims = await require('firebase-admin/auth').getAuth().verifyIdToken(firebase_id_token, true);
        } catch (e) {
            console.error('GOOGLE_TOKEN', e.code || e.name);
            return res.status(401).json({kod:'GOOGLE_TOKEN_GECERSIZ', hata:'Google oturumu dogrulanamadi.'});
        }

        if (claims.aud !== 'parkla-6aba3' || claims.firebase?.sign_in_provider !== 'google.com' || claims.email_verified !== true || !claims.uid || typeof claims.email !== 'string') {
            return res.status(403).json({hata:'Dogrulanmis Google hesabi gerekli.'});
        }

        const email = claims.email.trim().toLowerCase();

        await dbHazirBekle();

        c = await pool.connect();

        await c.query('BEGIN');
        await c.query('SELECT pg_advisory_xact_lock(7130622)');

        let k = (
            await c.query(
                'SELECT * FROM kullanicilar WHERE parkla_firebase_uid=$1 FOR UPDATE',
                [claims.uid]
            )
        ).rows[0];

        if (!k) {
            k = (
                await c.query(
                    'SELECT * FROM kullanicilar WHERE email=$1 FOR UPDATE',
                    [email]
                )
            ).rows[0];

            if (k) {
                if (k.parkla_firebase_uid) {
                    throw finalParkla.problem(409,'GOOGLE_HESAP_BAGLI','Bu hesap baska bir Google hesabina bagli.');
                }

                if (!k.eposta_dogrulandi || typeof mevcut_sifre !== 'string' || !mevcut_sifre) {
                    throw finalParkla.problem(409,'HESAP_BAGLAMA_GEREKLI','Mevcut PARKLA hesabinizi dogrulayip sifrenizle baglayin.');
                }

                if (!(await bcrypt.compare(mevcut_sifre,k.sifre_hash))) {
                    throw finalParkla.problem(401,'HESAP_SIFRE_HATALI','PARKLA sifresi yanlis.');
                }

                k = (
                    await c.query(
                        'UPDATE kullanicilar SET parkla_firebase_uid=$1 WHERE id=$2 RETURNING *',
                        [claims.uid,k.id]
                    )
                ).rows[0];

            } else {
                if (kvkk_onay !== true || typeof kvkk_surum !== 'string' || !kvkk_surum.trim() || kvkk_surum.length > 32) {
                    throw finalParkla.problem(400,'KVKK_ONAY_GEREKLI','Yeni kayit icin KVKK onayi gerekli.');
                }

                const hash = await bcrypt.hash(crypto.randomUUID(),10);

                k = (
                    await c.query(
                        'INSERT INTO kullanicilar (ad_soyad,email,sifre_hash,profil_fotografi_url,eposta_dogrulandi,kvkk_onay_tarihi,kvkk_surum,parkla_firebase_uid) VALUES ($1,$2,$3,$4,TRUE,CURRENT_TIMESTAMP,$5,$6) RETURNING *',
                        [
                            String(claims.name || email.split('@')[0]).slice(0,100),
                            email,
                            hash,
                            claims.picture || null,
                            kvkk_surum,
                            claims.uid
                        ]
                    )
                ).rows[0];
            }
        }

        if (!k.eposta_dogrulandi) {
            throw finalParkla.problem(403,'EPOSTA_DOGRULAMA_GEREKLI','PARKLA e-posta dogrulamasi gerekli.');
        }

        const token = jwt.sign(
            {id:k.id,email:k.email},
            process.env.JWT_SECRET,
            {expiresIn:'7d'}
        );

        await c.query('COMMIT');

        res.json({
            mesaj:'Google ile giris basarili!',
            token,
            kullanici:{
                id:k.id,
                ad_soyad:k.ad_soyad,
                email:k.email,
                telefon:k.telefon,
                telefon_dogrulandi:Boolean(k.telefon_dogrulandi),
                telefon_demo_dogrulandi:Boolean(k.telefon_demo_dogrulandi),
                profil_fotografi_url:k.profil_fotografi_url,
                toplam_puan:k.toplam_puan,
                guvenilirlik_puani:k.guvenilirlik_puani,
                rozet:k.rozet,
                eposta_dogrulandi:k.eposta_dogrulandi,
                ehliyet_dogrulandi:k.ehliyet_dogrulandi
            }
        });

    } catch (e) {
        if (c) await c.query('ROLLBACK').catch(()=>{});

        if (e.parkHttpStatus) {
            return res.status(e.parkHttpStatus).json(e.parkYaniti);
        }

        if (e.code === '23505') {
            return res.status(409).json({kod:'HESAP_CAKISMASI',hata:'Hesap kaydi degisti. Tekrar deneyin.'});
        }

        console.error('GOOGLE_OAUTH',e.code || e.name);

        res.status(503).json({hata:'Google girisi su anda tamamlanamadi.'});

    } finally {
        if (c) c.release();
    }
});

app.post('/api/auth/sifremi-unuttum', hassasIslemLimit, async (req, res) => {
    try {
        await dbHazirBekle();
        const { email } = req.body;
        if (!email) return res.status(400).json({ hata: 'E-posta zorunludur.' });

        const temizEmail = email.trim().toLowerCase();
        const kod = crypto.randomInt(100000,1000000).toString();
        const sonGecerlilik = new Date(Date.now() + 15 * 60 * 1000);

        const sonuc = await pool.query(
            "UPDATE kullanicilar SET dogrulama_kodu=$1,dogrulama_kodu_son_gecerlilik=$2,parkla_eposta_kod_amac='sifre' WHERE email=$3 RETURNING id",
            [kod, sonGecerlilik, temizEmail]
        );

        if (sonuc.rows.length === 0) return res.status(404).json({ hata: 'Bu e-posta ile kayıtlı kullanıcı yok.' });

        await epostaKoduGonder(temizEmail, 'PARKLA Şifre Sıfırlama Kodu', kod);
        res.json({ mesaj: 'Şifre sıfırlama kodu oluşturuldu.' });
    } catch (err) {
        hataKaydet('AUTH_SIFREMI_UNUTTUM', err);
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/auth/sifre-sifirla', hassasIslemLimit, async (req, res) => {
    try {
        await dbHazirBekle();
        const { email, kod, yeni_sifre } = req.body;
        if (!email || !kod || !yeni_sifre) {
            return res.status(400).json({ hata: 'E-posta, kod ve yeni şifre zorunludur.' });
        }
        if (yeni_sifre.length < 6) {
            return res.status(400).json({ hata: 'Yeni şifre en az 6 karakter olmalıdır.' });
        }

        const sonuc = await pool.query(
            'SELECT id, dogrulama_kodu, dogrulama_kodu_son_gecerlilik FROM kullanicilar WHERE email = $1',
            [email.trim().toLowerCase()]
        );

        if (sonuc.rows.length === 0) return res.status(404).json({ hata: 'Kullanıcı bulunamadı.' });
        const k = sonuc.rows[0];

        if (!k.dogrulama_kodu || k.dogrulama_kodu !== String(kod).trim() || new Date() > new Date(k.dogrulama_kodu_son_gecerlilik)) {
            return res.status(400).json({ hata: 'Kod hatalı veya süresi dolmuş.' });
        }

        const yeniHash = await bcrypt.hash(yeni_sifre, 10);
        const once=await pool.query("UPDATE kullanicilar SET sifre_hash=$1,dogrulama_kodu=NULL WHERE id=$2 AND dogrulama_kodu=$3 AND dogrulama_kodu_son_gecerlilik>now() AND parkla_eposta_kod_amac='sifre'",[yeniHash,k.id,String(kod).trim()]);
        if(!once.rowCount)return res.status(400).json({hata:'Kod geçersiz veya kullanılmış.'});
        res.json({ mesaj: 'Şifreniz başarıyla güncellendi!' });
    } catch (err) {
        hataKaydet('AUTH_SIFRE_SIFIRLA', err);
        res.status(500).json({ hata: err.message });
    }
});

// ================= HESAP, EHLİYET VE PROFİL YÖNETİMİ =================

app.put('/api/hesap/profil', tokenDogrula, async (req, res) => {
    try {
        await dbHazirBekle();
        const { ad_soyad, telefon, profil_fotografi_url, kvkk_surum } = req.body;
        const sonuc = await pool.query(
            `UPDATE kullanicilar 
             SET ad_soyad = COALESCE($1, ad_soyad),
                 telefon = COALESCE($2, telefon),
                 telefon_dogrulandi = CASE WHEN $2 IS NOT NULL AND $2 <> COALESCE(telefon, '') THEN FALSE ELSE telefon_dogrulandi END,
                 telefon_gercek_dogrulama_tarihi = CASE WHEN $2 IS NOT NULL AND $2 <> COALESCE(telefon, '') THEN NULL ELSE telefon_gercek_dogrulama_tarihi END,
                 telefon_demo_dogrulandi = CASE WHEN $2 IS NOT NULL AND $2 <> COALESCE(telefon, '') THEN false ELSE telefon_demo_dogrulandi END,
                 profil_fotografi_url = COALESCE($3, profil_fotografi_url),
                 kvkk_surum = COALESCE($4, kvkk_surum),
                 kvkk_onay_tarihi = CASE WHEN $4 IS NOT NULL THEN CURRENT_TIMESTAMP ELSE kvkk_onay_tarihi END
             WHERE id = $5
             RETURNING id, ad_soyad, email, telefon, telefon_dogrulandi, profil_fotografi_url, toplam_puan, guvenilirlik_puani, rozet, eposta_dogrulandi, ehliyet_dogrulandi, kvkk_onay_tarihi, kvkk_surum`,
            [
                ad_soyad ? ad_soyad.trim() : null,
                telefon || null,
                profil_fotografi_url || null,
                kvkk_surum || null,
                req.kullanici.id
            ]
        );
        res.json({ mesaj: 'Profil güncellendi.', kullanici: sonuc.rows[0] });
    } catch (err) {
        hataKaydet('HESAP_PROFIL_GUNCELLE', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/hesap/profil-fotografi', tokenDogrula, upload.single('fotograf'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ hata: 'Lütfen bir profil fotoğrafı seçin.' });

        const yukleme = await cloudinary.uploader.upload(req.file.path, {
            folder: 'parkla_profiller',
            public_id: `kullanici_${req.kullanici.id}`,
            overwrite: true,
            timeout: 15000
        });

        geciciDosyaSil(req.file.path);

        const sonuc = await pool.query(
            'UPDATE kullanicilar SET profil_fotografi_url = $1 WHERE id = $2 RETURNING id, ad_soyad, profil_fotografi_url',
            [yukleme.secure_url, req.kullanici.id]
        );

        res.json({
            mesaj: 'Profil fotoğrafı kalıcı olarak güncellendi.',
            profil_fotografi_url: yukleme.secure_url,
            kullanici: sonuc.rows[0]
        });
    } catch (err) {
        geciciDosyaSil(req.file?.path);
        hataKaydet('HESAP_PROFIL_FOTO', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: 'Profil fotoğrafı yüklenemedi.', detay: err.message });
    }
});

app.post(
    '/api/hesap/ehliyet-dogrula',
    tokenDogrula,
    upload.fields([
        { name: 'on_yuz', maxCount: 1 },
        { name: 'arka_yuz', maxCount: 1 },
        { name: 'fotograf', maxCount: 1 }
    ]),
    async (req, res) => {
        const onDosya = req.files?.on_yuz?.[0] || req.files?.fotograf?.[0];
        const arkaDosya = req.files?.arka_yuz?.[0];

        try {
            await dbHazirBekle();
            await finalParkla.appCheck(req);
            await finalParkla.inside(pool, finalParkla.fresh(req.body));
            if (!onDosya) {
                return res.status(400).json({ hata: 'Ehliyet ön yüz fotoğrafı (on_yuz veya fotograf) zorunludur.' });
            }

            const onBuffer = fs.readFileSync(onDosya.path);
            const onSonuc = await aiDosyaGonder('/analyze-license', onBuffer, onDosya.originalname || 'ehliyet_on.jpg', onDosya.mimetype);

            let arkaSonuc = null;
            if (arkaDosya) {
                const arkaBuffer = fs.readFileSync(arkaDosya.path);
                arkaSonuc = await aiDosyaGonder('/analyze-license-back', arkaBuffer, arkaDosya.originalname || 'ehliyet_arka.jpg', arkaDosya.mimetype);
            }

            geciciDosyaSil(onDosya?.path);
            geciciDosyaSil(arkaDosya?.path);

            const onStatus = String(onSonuc?.status || '').toUpperCase();
            const arkaStatus = String(arkaSonuc?.status || '').toUpperCase();

            const onReddedildi =
                onStatus === 'REJECTED' ||
                onSonuc?.is_valid === false ||
                onSonuc?.valid === false ||
                onSonuc?.is_driver_license === false ||
                onSonuc?.approved === false ||
                Boolean(onSonuc?.error) ||
                (typeof onSonuc?.confidence === 'number' && onSonuc.confidence < 0.5);

            const arkaReddedildi = arkaSonuc && (
                arkaStatus === 'REJECTED' ||
                arkaSonuc?.is_valid === false ||
                arkaSonuc?.valid === false ||
                arkaSonuc?.is_driver_license === false ||
                arkaSonuc?.approved === false ||
                Boolean(arkaSonuc?.error) ||
                (typeof arkaSonuc?.confidence === 'number' && arkaSonuc.confidence < 0.5)
            );

            const dogrulandiMi = Boolean(!onReddedildi && !arkaReddedildi);

            await pool.query(
                'UPDATE kullanicilar SET ehliyet_dogrulandi = $1 WHERE id = $2',
                [dogrulandiMi, req.kullanici.id]
            );

            if (!dogrulandiMi) {
                return res.status(400).json({
                    hata: 'Geçersiz ehliyet görseli. Lütfen net ve geçerli bir sürücü belgesi yükleyin.',
                    ehliyet_dogrulandi: false,
                    on_yuz_analiz: onSonuc,
                    arka_yuz_analiz: arkaSonuc
                });
            }

            const odulSonuc = await islemOdulVeGorevIsle(
                req.kullanici.id,
                [{ puan: 20, aciklama: 'Sürücü belgesi doğrulama bonusu', tekilAnahtar: `EHLIYET_ONAY_${req.kullanici.id}` }],
                []
            );
            await kullaniciItibariGuncelle(req.kullanici.id);

            return res.json({
                mesaj: `Ehliyetiniz başarıyla doğrulandı!${bonusMesajiOlustur(odulSonuc)}`,
                ehliyet_dogrulandi: true,
                kazanilan_xp: odulSonuc.toplam_kazanilan_xp,
                temel_xp: odulSonuc.temel_xp,
                gorev_bonus_xp: odulSonuc.gorev_bonus_xp,
                rozet_bonus_xp: odulSonuc.rozet_bonus_xp,
                toplam_puan: odulSonuc.toplam_puan,
                aktif_rozet: odulSonuc.aktif_rozet,
                yeni_rozetler: odulSonuc.yeni_rozetler,
                tamamlanan_gorevler: odulSonuc.tamamlanan_gorevler,
                on_yuz_analiz: onSonuc,
                arka_yuz_analiz: arkaSonuc
            });
        } catch (err) {
            geciciDosyaSil(onDosya?.path);
            geciciDosyaSil(arkaDosya?.path);
            if (err.parkHttpStatus) return res.status(err.parkHttpStatus).json(err.parkYaniti);
            hataKaydet('HESAP_EHLIYET_DOGRULA', err, { kullaniciId: req.kullanici.id });
            return res.status(502).json({
                hata: 'Ehliyet analiz servisine şu an ulaşılamıyor, doğrulama gerçekleştirilemedi.',
                ehliyet_dogrulandi: false,
                detay: err.message
            });
        }
    }
);

app.post('/api/hesap/eposta-degistir-istek', tokenDogrula, hassasIslemLimit, async (req, res) => {
    try {
        const { yeni_email, sifre } = req.body;
        if (!yeni_email || !sifre) {
            return res.status(400).json({ hata: 'Yeni e-posta ve mevcut şifreniz zorunludur.' });
        }

        const temizYeniEmail = yeni_email.trim().toLowerCase();
        const kullaniciSonuc = await pool.query('SELECT sifre_hash FROM kullanicilar WHERE id = $1', [req.kullanici.id]);
        const dogruMu = await bcrypt.compare(sifre, kullaniciSonuc.rows[0].sifre_hash);
        if (!dogruMu) return res.status(401).json({ hata: 'Mevcut şifreniz hatalı.' });

        const kullanimdaMi = await pool.query('SELECT id FROM kullanicilar WHERE email = $1', [temizYeniEmail]);
        if (kullanimdaMi.rows.length > 0) {
            return res.status(409).json({ hata: 'Bu e-posta adresi başka bir hesapta kullanılıyor.' });
        }

        const kod = crypto.randomInt(100000,1000000).toString();
        await dbHazirBekle();
        const nonce=crypto.randomUUID();
        const digest=crypto.createHmac('sha256',process.env.JWT_SECRET).update(nonce+':'+kod).digest('hex');
        await pool.query("INSERT INTO parkla_eposta_degisim(kullanici_id,nonce,yeni_email,kod_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval '15 minutes') ON CONFLICT(kullanici_id) DO UPDATE SET nonce=EXCLUDED.nonce,yeni_email=EXCLUDED.yeni_email,kod_hash=EXCLUDED.kod_hash,expires_at=EXCLUDED.expires_at,attempts=0",[req.kullanici.id,nonce,temizYeniEmail,digest]);
        const dogrulamaToken = jwt.sign(
            { id: req.kullanici.id, yeni_email: temizYeniEmail, nonce, amac: 'eposta_degisim' },
            process.env.JWT_SECRET,
            { expiresIn: '15m' }
        );

        await epostaKoduGonder(temizYeniEmail, 'PARKLA Yeni E-posta Doğrulama Kodu', kod);
        res.json({
            mesaj: 'Doğrulama kodu oluşturuldu.',
            dogrulama_token: dogrulamaToken
        });
    } catch (err) {
        hataKaydet('HESAP_EPOSTA_ISTEK', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/hesap/eposta-degistir-onayla', tokenDogrula, hassasIslemLimit, async (req, res) => {
    try {
        const { kod, dogrulama_token } = req.body;
        if (!kod || !dogrulama_token) {
            return res.status(400).json({ hata: 'Doğrulama kodu ve token zorunludur.' });
        }

        const cozulmus = jwt.verify(dogrulama_token, process.env.JWT_SECRET);
        if(cozulmus.amac!=='eposta_degisim'||String(cozulmus.id)!==String(req.kullanici.id)||!cozulmus.nonce) return res.status(400).json({hata:'Doğrulama tokenı geçersiz.'});
        await dbHazirBekle();
        const digest=crypto.createHmac('sha256',process.env.JWT_SECRET).update(cozulmus.nonce+':'+String(kod).trim()).digest('hex');
        const r=await pool.query(`WITH used AS (DELETE FROM parkla_eposta_degisim WHERE kullanici_id=$1 AND nonce=$2 AND kod_hash=$3 AND expires_at>now() RETURNING yeni_email)
           UPDATE kullanicilar SET email=used.yeni_email,eposta_dogrulandi=TRUE FROM used WHERE id=$1 RETURNING email`,[req.kullanici.id,cozulmus.nonce,digest]);
        if(!r.rowCount)return res.status(400).json({hata:'Kod hatalı, süresi dolmuş veya kullanılmış.'});
        res.json({ mesaj: 'E-posta adresiniz başarıyla güncellendi!', email: cozulmus.yeni_email });
    } catch (err) {
        hataKaydet('HESAP_EPOSTA_ONAY', err, { kullaniciId: req.kullanici.id });
        res.status(400).json({ hata: 'Kodun süresi dolmuş veya geçersiz.' });
    }
});

app.put('/api/hesap/sifre-degistir', tokenDogrula, async (req, res) => {
    try {
        const { eski_sifre, yeni_sifre } = req.body;
        if (!eski_sifre || !yeni_sifre || yeni_sifre.length < 6) {
            return res.status(400).json({ hata: 'Mevcut şifre ve en az 6 karakterli yeni şifre zorunludur.' });
        }

        const sonuc = await pool.query('SELECT sifre_hash FROM kullanicilar WHERE id = $1', [req.kullanici.id]);
        const dogruMu = await bcrypt.compare(eski_sifre, sonuc.rows[0].sifre_hash);

        if (!dogruMu) return res.status(401).json({ hata: 'Mevcut şifreniz hatalı.' });

        const yeniHash = await bcrypt.hash(yeni_sifre, 10);
        await pool.query('UPDATE kullanicilar SET sifre_hash = $1 WHERE id = $2', [yeniHash, req.kullanici.id]);
        res.json({ mesaj: 'Şifreniz değiştirildi.' });
    } catch (err) {
        hataKaydet('HESAP_SIFRE_DEGISTIR', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.delete('/api/hesap/sil', tokenDogrula, async (req, res) => {
    const kullaniciId = req.kullanici.id;
    try {
        await pool.query('DELETE FROM dogrulama_oylari WHERE oy_veren_kullanici_id = $1 OR park_id IN (SELECT id FROM park_noktalari WHERE bildiren_kullanici_id = $1)', [kullaniciId]).catch(() => {});
        await pool.query('DELETE FROM kullanici_gorev_ilerleme WHERE kullanici_id = $1', [kullaniciId]).catch(() => {});
        await pool.query('DELETE FROM puan_gecmisi WHERE kullanici_id = $1', [kullaniciId]).catch(() => {});
        await pool.query('DELETE FROM favori_otoparklar WHERE kullanici_id = $1', [kullaniciId]).catch(() => {});
        await pool.query('DELETE FROM kullanici_rozetleri WHERE kullanici_id = $1', [kullaniciId]).catch(() => {});
        await pool.query('DELETE FROM araclar WHERE kullanici_id = $1', [kullaniciId]).catch(() => {});
        await pool.query('DELETE FROM park_noktalari WHERE bildiren_kullanici_id = $1', [kullaniciId]).catch(() => {});
        await pool.query('DELETE FROM kullanicilar WHERE id = $1', [kullaniciId]);
        res.json({ mesaj: 'Hesabınız ve ilişkili verileriniz kalıcı olarak silindi.' });
    } catch (err) {
        hataKaydet('HESAP_SIL', err, { kullaniciId });
        res.status(500).json({ hata: 'Hesap silinemedi.', detay: err.message });
    }
});

// ================= KAYITLI ARAÇLAR =================

app.get('/api/araclar', tokenDogrula, async (req, res) => {
    try {
        const { rows } = await pool.query(
            'SELECT * FROM araclar WHERE kullanici_id = $1 ORDER BY varsayilan_mi DESC, id DESC',
            [req.kullanici.id]
        );
        res.json(rows);
    } catch (err) {
        hataKaydet('ARAC_LISTELE', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/araclar', tokenDogrula, async (req, res) => {
    try {
        const { plaka, marka_model, renk, varsayilan_mi } = req.body;
        if (!plaka) return res.status(400).json({ hata: 'Plaka zorunludur.' });

        const mevcutSayisi = await pool.query('SELECT COUNT(*)::INT AS sayi FROM araclar WHERE kullanici_id = $1', [req.kullanici.id]);
        const varsayilanOlsun = mevcutSayisi.rows[0].sayi === 0 ? true : !!varsayilan_mi;

        if (varsayilanOlsun) {
            await pool.query('UPDATE araclar SET varsayilan_mi = FALSE WHERE kullanici_id = $1', [req.kullanici.id]);
        }

        const { rows } = await pool.query(
            `INSERT INTO araclar (kullanici_id, plaka, marka_model, renk, varsayilan_mi)
             VALUES ($1, $2, $3, $4, $5) RETURNING *`,
            [req.kullanici.id, plaka.trim().toUpperCase(), marka_model || null, renk || null, varsayilanOlsun]
        );
        res.status(201).json({ mesaj: 'Araç eklendi.', arac: rows[0] });
    } catch (err) {
        hataKaydet('ARAC_EKLE', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.put('/api/araclar/:id', tokenDogrula, async (req, res) => {
    try {
        const { plaka, marka_model, renk, varsayilan_mi } = req.body;
        if (varsayilan_mi) {
            await pool.query('UPDATE araclar SET varsayilan_mi = FALSE WHERE kullanici_id = $1', [req.kullanici.id]);
        }

        const { rows } = await pool.query(
            `UPDATE araclar 
             SET plaka = COALESCE($1, plaka),
                 marka_model = COALESCE($2, marka_model),
                 renk = COALESCE($3, renk),
                 varsayilan_mi = COALESCE($4, varsayilan_mi)
             WHERE id = $5 AND kullanici_id = $6 RETURNING *`,
            [plaka ? plaka.trim().toUpperCase() : null, marka_model, renk, varsayilan_mi, req.params.id, req.kullanici.id]
        );

        if (rows.length === 0) return res.status(404).json({ hata: 'Araç bulunamadı.' });
        res.json({ mesaj: 'Araç güncellendi.', arac: rows[0] });
    } catch (err) {
        hataKaydet('ARAC_GUNCELLE', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.patch('/api/araclar/:id/varsayilan', tokenDogrula, async (req, res) => {
    try {
        const kontrol = await pool.query('SELECT id FROM araclar WHERE id = $1 AND kullanici_id = $2', [req.params.id, req.kullanici.id]);
        if (kontrol.rows.length === 0) return res.status(404).json({ hata: 'Araç bulunamadı.' });

        await pool.query('UPDATE araclar SET varsayilan_mi = FALSE WHERE kullanici_id = $1', [req.kullanici.id]);
        const { rows } = await pool.query(
            'UPDATE araclar SET varsayilan_mi = TRUE WHERE id = $1 AND kullanici_id = $2 RETURNING *',
            [req.params.id, req.kullanici.id]
        );
        res.json({ mesaj: 'Varsayılan araç güncellendi.', arac: rows[0] });
    } catch (err) {
        hataKaydet('ARAC_VARSAYILAN', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.delete('/api/araclar/:id', tokenDogrula, async (req, res) => {
    try {
        const silinen = await pool.query(
            'DELETE FROM araclar WHERE id = $1 AND kullanici_id = $2 RETURNING varsayilan_mi',
            [req.params.id, req.kullanici.id]
        );
        if (silinen.rows.length === 0) return res.status(404).json({ hata: 'Araç bulunamadı.' });

        if (silinen.rows[0].varsayilan_mi) {
            await pool.query(
                `UPDATE araclar SET varsayilan_mi = TRUE 
                 WHERE id = (SELECT id FROM araclar WHERE kullanici_id = $1 ORDER BY id DESC LIMIT 1)`,
                [req.kullanici.id]
            );
        }

        res.json({ mesaj: 'Araç silindi.' });
    } catch (err) {
        hataKaydet('ARAC_SIL', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

// ================= PARK VE TOPLULUK SİSTEMİ =================

function parkGuncellikBilgisi(park) {
    const tarih = park.guncellenme_tarihi || park.olusturulma_tarihi;
    const zaman = tarih ? new Date(tarih).getTime() : NaN;
    const simdi = Date.now();
    const gecerli = Number.isFinite(zaman);
    const dakika = gecerli ? Math.max(0, (simdi - zaman) / 60000) : null;
    const dk = dakika === null ? null : Math.round(dakika * 10) / 10;

    const expired =
        !gecerli ||
        park.durum === 'suresi_doldu' ||
        simdi - zaman >= AKTIF_NOKTA_DAKIKA * 60000;

    const fresh = !expired && ['bos', 'dolu'].includes(park.durum);

    const status = expired
        ? 'EXPIRED'
        : park.durum === 'bos'
        ? 'AVAILABLE'
        : park.durum === 'dolu'
        ? 'FULL'
        : 'UNKNOWN';

    const bos = fresh && park.durum === 'bos' ? 1 : 0;

    const confidence = expired
        ? 'EXPIRED'
        : dakika <= 3
        ? 'HIGH_CONFIDENCE'
        : dakika <= 10
        ? 'MODERATE_CONFIDENCE'
        : 'LOW_CONFIDENCE';

    const updated = !gecerli
        ? 'Güncelleme zamanı bilinmiyor'
        : expired
        ? '15 dk önce güncellendi'
        : dakika <= 3
        ? '1-3 dk önce güncellendi'
        : dakika <= 10
        ? '5-10 dk önce güncellendi'
        : '10-15 dk önce güncellendi';

    const label = expired
        ? 'Güncel değil'
        : status === 'AVAILABLE'
        ? '1 Boş Yer'
        : status === 'FULL'
        ? 'Dolu'
        : 'Bilinmiyor';

    return {
        ...park,
        guncellenme_tarihi: gecerli ? new Date(zaman).toISOString() : null,
        last_updated_at: gecerli ? new Date(zaman).toISOString() : null,
        elapsed_minutes: dk,
        updated_text: updated,
        display_label: label + ' – ' + updated,
        is_fresh: fresh,
        is_expired: expired,
        status,
        available_spots: bos,
        spot_confidence: confidence,
        notification_message: expired ? 'Bu park verisi zaman aşımına uğradı.' : null,
        latitude: Number(park.enlem),
        longitude: Number(park.boylam),
        expires_at: gecerli
            ? new Date(zaman + AKTIF_NOKTA_DAKIKA * 60000).toISOString()
            : null
    };
}

function parkKayitHatasi(status, hata, kod, park_id) {
    const err = new Error(hata);
    err.parkHttpStatus = status;
    err.parkYaniti = { hata, kod, park_id };
    return err;
}

async function parkNoktasiKaydet({
    kullaniciId,
    kayitBoylam,
    kayitEnlem,
    fotograf_url,
    aracTurleri,
    guvenSkoru,
    aiOnayli,
    bildirilenDurum,
    parkIdMetin, cekim, dogrulamaId = null
}) {
    const client = await pool.connect();

    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(7130615)');
        await finalParkla.inside(client, {lat:kayitEnlem,lng:kayitBoylam});
        if (!aiOnayli) throw finalParkla.problem(400, 'AI_ONAY_GEREKLI', 'AI onayı zorunlu.');
        await finalParkla.beginCapture(client,kullaniciId,cekim);

        if(dogrulamaId){
            const locked=(await client.query("SELECT allowed_vehicles FROM park_noktalari WHERE id=$1 FOR UPDATE",[parkIdMetin])).rows[0];
            if(!locked)throw finalParkla.problem(410,"ISTEK_SURESI_DOLDU","Park noktasi artik aktif degil.");
            await parklaVerify.check(client,dogrulamaId,kullaniciId,cekim,parkIdMetin,finalParkla);
            aracTurleri=locked.allowed_vehicles;
        }
        const {eslesen,hedefPark}=await parklaNoktaBul(client,cekim.p,parkIdMetin);
        if(dogrulamaId&&(!hedefPark||String(hedefPark.id)!==String(parkIdMetin)))throw finalParkla.problem(410,"ISTEK_SURESI_DOLDU","Park noktasi artik aktif degil.");
        const anchor=hedefPark||eslesen;
        kayitEnlem=anchor?Number(anchor.enlem):cekim.p.lat;
        kayitBoylam=anchor?Number(anchor.boylam):cekim.p.lng;
        await finalParkla.inside(client,{lat:kayitEnlem,lng:kayitBoylam});

        if (!dogrulamaId && hedefPark && hedefPark.durum === bildirilenDurum) {
            throw parkKayitHatasi(
                409,
                'Bu park noktası zaten aynı durumda aktif.',
                'AYNI_NOKTA_MEVCUT',
                hedefPark.id
            );
        }

        if (!aiOnayli) {
            const eski = await client.query(
                `SELECT id FROM park_noktalari
                 WHERE durum IN ('bos','dolu','suresi_doldu')
                   AND ST_DWithin(
                       konum,
                       ST_SetSRID(ST_MakePoint($1,$2),4326)::geography,
                       $3
                   )
                 LIMIT 1`,
                [kayitBoylam, kayitEnlem, AYNI_NOKTA_YARICAP_METRE]
            );

            if (hedefPark || eski.rows.length) {
                throw parkKayitHatasi(
                    400,
                    'Bu noktanın yeniden bildirimi için AI onaylı yeni fotoğraf zorunludur.',
                    'YENI_FOTOGRAF_GEREKLI',
                    hedefPark?.id || eski.rows[0]?.id
                );
            }
        }

        let sonuc;

        if (hedefPark) {
            sonuc = await client.query(
                `UPDATE park_noktalari
                 SET fotograf_url = $1,
                     allowed_vehicles = $2,
                     guncel_guven_skoru = $3,
                     ai_onayli_mi = $4,
                     durum = $5,
                     guncellenme_tarihi = CURRENT_TIMESTAMP
                 WHERE id = $6
                 RETURNING id, bildiren_kullanici_id, fotograf_url,
                           enlem, boylam, allowed_vehicles,
                           guncel_guven_skoru, durum, ai_onayli_mi,
                           olusturulma_tarihi, guncellenme_tarihi`,
                [
                    fotograf_url,
                    aracTurleri,
                    guvenSkoru,
                    aiOnayli,
                    bildirilenDurum,
                    hedefPark.id
                ]
            );
        } else {
            sonuc = await client.query(
                `INSERT INTO park_noktalari (
                    bildiren_kullanici_id,
                    fotograf_url,
                    konum,
                    enlem,
                    boylam,
                    allowed_vehicles,
                    guncel_guven_skoru,
                    ai_onayli_mi,
                    durum,
                    guncellenme_tarihi
                 )
                 VALUES (
                    $1, $2,
                    ST_SetSRID(ST_MakePoint($3, $4),4326)::geography,
                    $4, $3, $5, $6, $7, $8, CURRENT_TIMESTAMP
                 )
                 RETURNING id, bildiren_kullanici_id, fotograf_url,
                           enlem, boylam, allowed_vehicles,
                           guncel_guven_skoru, durum, ai_onayli_mi,
                           olusturulma_tarihi, guncellenme_tarihi`,
                [
                    kullaniciId,
                    fotograf_url,
                    kayitBoylam,
                    kayitEnlem,
                    aracTurleri,
                    guvenSkoru,
                    aiOnayli,
                    bildirilenDurum
                ]
            );
        }

        const park = sonuc.rows[0];
        park.parkla_fiziksel_id=anchor?anchor.fiziksel_id:park.id;
        park.parkla_gps_accuracy=anchor?anchor.parkla_gps_accuracy:cekim.p.accuracy;
        if(!hedefPark)await client.query('UPDATE park_noktalari SET parkla_fiziksel_id=$2,parkla_gps_accuracy=$3 WHERE id=$1',[park.id,park.parkla_fiziksel_id,park.parkla_gps_accuracy]);
        const ops=dogrulamaId ? [{puan:10,aciklama:"Park dogrulamasi [PARK_DOGRULAMA_"+park.id+"_"+kullaniciId+"]",tekilAnahtar:"DOGRULAMA_ISTEK_"+dogrulamaId}] : hedefPark
            ? [{puan:25,aciklama:'Park konumu guncellemesi [PARK_GUNCELLE_'+park.id+'_'+kullaniciId+']',tekilAnahtar:'PARK_GUNCELLE_'+park.id+'_'+kullaniciId+'_'+cekim.id}]
            : [{puan:15,aciklama:'Yeni park bildirimi',tekilAnahtar:'PARK_EKLE_'+park.id},{puan:10,aciklama:'AI dogrulamali park bildirimi bonusu',tekilAnahtar:'PARK_AI_'+park.id}];
        const odulSonuc=await islemOdulVeGorevIsle(kullaniciId,ops,dogrulamaId?[]:hedefPark?['park_guncelle']:['park_ekle','park_ai_onay'],park,client);
        await finalParkla.accepted(client,kullaniciId,park,cekim,dogrulamaId?'dogrulama':hedefPark?'durum_guncellendi':'yeni_kayit',odulSonuc.toplam_kazanilan_xp);
        if(dogrulamaId)await parklaVerify.complete(client,dogrulamaId,kullaniciId,park);
        else await parklaPush.enqueue(client,park,kullaniciId);
        await client.query('COMMIT');
        void pushRoutes.run();
        const v=odulSonuc.bildirimVerisi;
        if(v) kazanimBildirimiGonder(kullaniciId,v.temelXp,v.gorevSonuc,v.rozetSonuc,v.gorevOlaylari);
        return { hedefPark, park, odulSonuc };
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

app.get('/api/park/yakindakiler', finalRoutes.gps(), async (req, res) => {
    try {
        const { lat, lng, mesafe = 5000 } = req.query;
        const {lat:enlem,lng:boylam} = req.parklaGPS;
        if (!koordinatGecerliMi(enlem, boylam)) {
            return res.status(400).json({ hata: 'Geçerli lat (-90..90) ve lng (-180..180) değerleri gönderin.' });
        }

        const sorgu = `
            SELECT id, bildiren_kullanici_id, fotograf_url, enlem, boylam, 
                   allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi, guncellenme_tarihi,
                   ROUND(ST_Distance(konum, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography)) AS mesafe_metre
            FROM park_noktalari
            WHERE durum = 'bos'
              AND EXISTS (SELECT 1 FROM parkla_il_siniri b WHERE ST_Covers(b.geom,park_noktalari.konum::geometry))
              AND COALESCE(guncellenme_tarihi, olusturulma_tarihi) > NOW() - ($4::INT * INTERVAL '1 minute')
              AND ST_DWithin(konum, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
            ORDER BY mesafe_metre ASC;
        `;

        const sonuc = await pool.query(sorgu, [boylam, enlem, parseInt(mesafe, 10) || 5000, AKTIF_NOKTA_DAKIKA]);
        res.json(sonuc.rows.map(parkGuncellikBilgisi).filter(p => p.is_fresh));
    } catch (err) {
        hataKaydet('PARK_YAKINDAKILER', err);
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/park/ekle', tokenDogrula, upload.single('fotograf'), async (req, res) => {
    try {
        const { allowed_vehicles, durum, park_id } = req.body;
        const hamEnlem = req.body.enlem !== undefined && req.body.enlem !== '' ? req.body.enlem : req.body.latitude;
        const hamBoylam = req.body.boylam !== undefined && req.body.boylam !== '' ? req.body.boylam : req.body.longitude;
        let { fotograf_url } = req.body;
        const kullaniciId = req.kullanici.id;

        const parsedEnlem = koordinatSayiyaCevir(hamEnlem);
        const parsedBoylam = koordinatSayiyaCevir(hamBoylam);

        if (!koordinatGecerliMi(parsedEnlem, parsedBoylam)) {
            geciciDosyaSil(req.file?.path);
            return res.status(400).json({ hata: 'Geçerli enlem (-90..90) ve boylam (-180..180) bilgisi zorunludur.' });
        }

        await dbHazirBekle();
        await finalParkla.appCheck(req);
        const cekim = await finalParkla.captureData(pool,req);

        const dogrulamaId = req.body.dogrulama_id === undefined ? null : req.body.dogrulama_id;
        if(dogrulamaId!==null && (typeof dogrulamaId!=="string" || !dogrulamaId || !["bos","dolu","empty","occupied"].includes(durum)))throw finalParkla.problem(400,"DOGRULAMA_GECERSIZ","Dogrulama ID ve park durumu gerekli.");
        const bildirilenDurum = (durum === 'dolu' || durum === 'occupied') ? 'dolu' : 'bos';
        const beklenenAiDurumu = bildirilenDurum === 'dolu' ? 'occupied' : 'empty';

        // ---- Park noktası bazlı tekrar / durum geçişi kontrolü ----
        const parkIdMetin = park_id !== undefined && park_id !== null ? String(park_id).trim() : '';
        if(parkIdMetin && !/^\d+$/.test(parkIdMetin))throw finalParkla.problem(400,'PARK_ID_GECERSIZ','Gecersiz park_id.');
        if(dogrulamaId)await parklaVerify.check(pool,dogrulamaId,kullaniciId,cekim,parkIdMetin,finalParkla);
        let {hedefPark}=await parklaNoktaBul(pool,cekim.p,parkIdMetin);
        if(dogrulamaId&&(!hedefPark||String(hedefPark.id)!==String(parkIdMetin)))throw finalParkla.problem(410,"ISTEK_SURESI_DOLDU","Park noktasi artik aktif degil.");

        const durumDegisikligiMi = Boolean(hedefPark && hedefPark.durum !== bildirilenDurum);

        if (!dogrulamaId && hedefPark && !durumDegisikligiMi) {
            geciciDosyaSil(req.file?.path);
            const ayniKullaniciMi = Number(hedefPark.bildiren_kullanici_id) === Number(kullaniciId);
            const sonHareket = hedefPark.guncellenme_tarihi || hedefPark.olusturulma_tarihi;
            const gecenDk = (Date.now() - new Date(sonHareket).getTime()) / 60000;

            if (ayniKullaniciMi && gecenDk <= AYNI_KULLANICI_TEKRAR_DAKIKA) {
                return res.status(409).json({
                    hata: 'Bu park noktasını son 10 dakika içinde aynı durumla zaten bildirdiniz.',
                    kod: 'AYNI_KULLANICI_TEKRAR',
                    park_id: hedefPark.id,
                    mevcut_durum: hedefPark.durum
                });
            }

            return res.status(409).json({
                hata: ayniKullaniciMi
                    ? 'Bu park noktası zaten aynı durumla aktif. Durum değiştiyse yeni fotoğraf ve yeni durumla güncelleyebilirsiniz.'
                    : 'Bu park noktası zaten aynı durumla aktif olarak bildirildi. Mevcut noktayı oylayabilir veya durum değiştiyse yeni fotoğrafla güncelleyebilirsiniz.',
                kod: 'AYNI_NOKTA_MEVCUT',
                park_id: hedefPark.id,
                mevcut_durum: hedefPark.durum
            });
        }

        if (durumDegisikligiMi && !req.file) {
            return res.status(400).json({
                hata: 'Mevcut park noktasının durumunu güncellemek için güncel fotoğraf zorunludur.',
                park_id: hedefPark.id,
                mevcut_durum: hedefPark.durum
            });
        }

        // ---- AI doğrulaması ve konum eşleştirmesi ----
        let aiOnayli = false;
        let guvenSkoru = 50;
        let aiAracTurleri = null;
        let aiYanit = null;
        let kayitEnlem = parsedEnlem;
        let kayitBoylam = parsedBoylam;
        let aiKonum = {
            latitude: parsedEnlem,
            longitude: parsedBoylam,
            is_location_valid: true,
            location_warning: null
        };

        if (req.file) {
            const hazirBuffer = fs.readFileSync(req.file.path);
            const hazirMime = cekim.mime;

            try {
                aiYanit = await aiDosyaGonder(
                    '/analyze-image',
                    hazirBuffer,
                    req.file.originalname || 'park.jpg',
                    hazirMime,
                    {
                        expected_status: beklenenAiDurumu,
                        latitude: parsedEnlem,
                        longitude: parsedBoylam
                    }
                );
            } catch (aiErr) {
                geciciDosyaSil(req.file.path);
                hataKaydet('AI_PARK_ANALIZ_BAGLANTI', aiErr, { kullaniciId });
                return res.status(502).json({
                    hata: 'Yapay zekâ görüntü analiz servisine şu an ulaşılamıyor, bildirim kaydedilmedi.',
                    detay: aiErr.message
                });
            }

            console.log('Yeni Park AI Analiz durumu:', String(aiYanit?.status || 'BILINMIYOR'));

            if (!aiYanit?.location || aiYanit.location.is_location_valid !== true) {
                throw finalParkla.problem(400,'AI_KONUM_GECERSIZ','AI konum doğrulaması başarısız.');
            }
            if (aiYanit?.location) {
                aiKonum = aiYanit.location;
                if (aiYanit.location.is_location_valid === false) {
                    geciciDosyaSil(req.file.path);
                    return res.status(400).json({
                        hata: aiYanit.location.location_warning || 'Gönderilen konum bilgileri geçersiz.',
                        konum: aiYanit.location
                    });
                }
                const aiLat = koordinatSayiyaCevir(aiYanit.location.latitude);
                const aiLng = koordinatSayiyaCevir(aiYanit.location.longitude);
                if (!koordinatGecerliMi(aiLat,aiLng) || finalParkla.meters(cekim.p,{lat:aiLat,lng:aiLng})>50) throw finalParkla.problem(400,'AI_KONUM_UYUSMAZLIGI','AI konumu GPS ile uyuşmuyor.');
                await finalParkla.inside(pool,{lat:aiLat,lng:aiLng});
                kayitEnlem=aiLat; kayitBoylam=aiLng;
            }

            const aiStatus = String(aiYanit?.status || aiYanit?.decision || '').toUpperCase();
            const reddedildiMi =
                aiStatus !== 'APPROVED' ||
                aiYanit?.is_valid_parking_image !== true ||
                aiYanit?.has_no_parking_sign === true ||
                Boolean(aiYanit?.is_prohibited) ||
                Boolean(aiYanit?.prohibited_sign_detected) ||
                Boolean(aiYanit?.no_parking_sign) ||
                aiYanit?.is_valid === false ||
                aiYanit?.valid === false ||
                aiYanit?.is_parking_spot === false ||
                aiYanit?.is_relevant === false ||
                aiYanit?.approved === false ||
                Boolean(aiYanit?.error);

            if (reddedildiMi) {
                geciciDosyaSil(req.file.path);
                return res.status(400).json({
                    hata: aiYanit?.reason || aiYanit?.message || 'Görsel yapay zekâ tarafından reddedildi (alakasız fotoğraf veya park yasağı). Bildirim kaydedilmedi ve XP verilmedi.',
                    ai_durum: aiStatus || 'REJECTED',
                    ai_yanit: aiYanit
                });
            }

            let aiBosMu = null;
            if (typeof aiYanit?.is_empty_spot === 'boolean') {
                aiBosMu = aiYanit.is_empty_spot;
            } else if (typeof aiYanit?.is_empty === 'boolean') {
                aiBosMu = aiYanit.is_empty;
            } else if (typeof aiYanit?.has_empty_spot === 'boolean') {
                aiBosMu = aiYanit.has_empty_spot;
            }

            if (aiBosMu === null) throw finalParkla.problem(400,'AI_DURUM_GECERSIZ','AI park durumunu doğrulamadı.');
            if (aiBosMu !== null) {
                const aiTespitDurumu = aiBosMu ? 'bos' : 'dolu';
                if (aiTespitDurumu !== bildirilenDurum) {
                    geciciDosyaSil(req.file.path);
                    return res.status(400).json({
                        hata: `Seçtiğiniz durum (${bildirilenDurum}) ile yapay zekâ tespiti (${aiTespitDurumu}) uyuşmuyor. Bildirim kaydedilmedi ve XP verilmedi.`,
                        secilen_durum: bildirilenDurum,
                        ai_tespit_durumu: aiTespitDurumu,
                        ai_yanit: aiYanit
                    });
                }
            }

            aiOnayli = true;
            const hamGuven = aiYanit?.confidence_score ?? aiYanit?.confidence ?? aiYanit?.spot_confidence ?? aiYanit?.score;
            if (typeof hamGuven === 'number') {
                guvenSkoru = hamGuven <= 1 ? Math.round(hamGuven * 100) : Math.round(hamGuven);
                guvenSkoru = Math.max(0, Math.min(100, guvenSkoru));
            } else {
                guvenSkoru = 85;
            }

            if (Array.isArray(aiYanit?.allowed_vehicles)) {
                aiAracTurleri = aiYanit.allowed_vehicles;
            } else if (Array.isArray(aiYanit?.vehicle_types)) {
                aiAracTurleri = aiYanit.vehicle_types;
            }

            const yukleme = await cloudinary.uploader.upload(req.file.path, {
                folder: 'akilli_park_fotograflar',
                timeout: 15000
            });
            fotograf_url = yukleme.secure_url;
            geciciDosyaSil(req.file.path);
        }

        let aracTurleri = aiAracTurleri || ['car'];
        if (Array.isArray(allowed_vehicles)) {
            aracTurleri = allowed_vehicles;
        } else if (typeof allowed_vehicles === 'string' && allowed_vehicles.trim()) {
            try {
                aracTurleri = JSON.parse(allowed_vehicles);
            } catch {
                aracTurleri = [allowed_vehicles.trim()];
            }
        }

        const kayitSonucu = await parkNoktasiKaydet({
            kullaniciId, kayitBoylam, kayitEnlem, fotograf_url,
            aracTurleri, guvenSkoru, aiOnayli, bildirilenDurum, parkIdMetin, cekim, dogrulamaId
        });

        hedefPark = kayitSonucu.hedefPark;
        if(dogrulamaId){
            const o=kayitSonucu.odulSonuc;
            return res.status(200).json({islem:"dogrulama",dogrulama_id:dogrulamaId,yeni_durum:bildirilenDurum,temel_xp:o.temel_xp,kazanilan_xp:o.toplam_kazanilan_xp,gorev_bonus_xp:o.gorev_bonus_xp,rozet_bonus_xp:o.rozet_bonus_xp,toplam_puan:o.toplam_puan,park_xp_siniri:Boolean(o.park_xp_siniri),park_noktasi:parkGuncellikBilgisi(kayitSonucu.park),mesaj:o.park_xp_siniri?"Park dogrulandi; son 24 saatte XP kazandiniz.":"Park dogrulandi ve +10 XP kazandiniz."});
        }

        if (hedefPark) {
            const guncelPark = kayitSonucu.park;

            const ayniKullaniciMi = Number(hedefPark.bildiren_kullanici_id) === Number(kullaniciId);
            if (guncelPark && !ayniKullaniciMi) {
                void kullaniciyaBildirimGonder(
                    hedefPark.bildiren_kullanici_id,
                    'Park noktanın durumu değişti',
                    `Bildirdiğin park noktası güncellendi: ${bildirilenDurum === 'bos' ? 'Boş' : 'Dolu'}.`,
                    {
                        tip: 'park_durum',
                        ekran: 'park_detay',
                        park_id: guncelPark.id,
                        durum: bildirilenDurum
                    }
                );
            }
            const odulSonuc = kayitSonucu.odulSonuc;
            let mesaj = `Park noktası ${bildirilenDurum} olarak doğrulandı ve güncellendi.`;
            {
                if (odulSonuc.park_xp_siniri) {
                    mesaj = 'Park durumu doğrulandı ve süre yenilendi. Bu konum için son 24 saatte XP kazandınız.';
                } else if (odulSonuc.eklendi) {
                    mesaj = `Park noktası ${bildirilenDurum} olarak doğrulandı, güncellendi ve +25 XP${bonusMesajiOlustur(odulSonuc)} kazandınız!`;
                } else {
                    mesaj = `Park noktası ${bildirilenDurum} olarak doğrulandı ve güncellendi. (Bu nokta için güncelleme XP'si daha önce alındı.)`;
                }
            }

            await kullaniciItibariGuncelle(kullaniciId).catch(err=>hataKaydet('ITIBAR_SONRASI',err));

            return res.status(200).json({
                islem: 'durum_guncellendi',
                onceki_durum: hedefPark.durum,
                yeni_durum: bildirilenDurum,
                kazanilan_xp: odulSonuc.toplam_kazanilan_xp,
                temel_xp: odulSonuc.temel_xp,
                gorev_bonus_xp: odulSonuc.gorev_bonus_xp,
                rozet_bonus_xp: odulSonuc.rozet_bonus_xp,
                toplam_puan: odulSonuc.toplam_puan,
                aktif_rozet: odulSonuc.aktif_rozet,
                yeni_rozetler: odulSonuc.yeni_rozetler,
                tamamlanan_gorevler: odulSonuc.tamamlanan_gorevler,
                mesaj,
                park_noktasi: parkGuncellikBilgisi(guncelPark),
                park_xp_siniri: Boolean(odulSonuc.park_xp_siniri),
                konum: aiKonum,
                ai_yanit: aiYanit
            });
        }

        const yeniPark = kayitSonucu.park;

        const odulSonuc = kayitSonucu.odulSonuc;
        await kullaniciItibariGuncelle(kullaniciId).catch(err=>hataKaydet('ITIBAR_SONRASI',err));

        const bazXp = odulSonuc.temel_xp;
        return res.status(201).json({
            islem: 'yeni_kayit',
            kazanilan_xp: odulSonuc.toplam_kazanilan_xp,
            temel_xp: odulSonuc.temel_xp,
            gorev_bonus_xp: odulSonuc.gorev_bonus_xp,
            rozet_bonus_xp: odulSonuc.rozet_bonus_xp,
            toplam_puan: odulSonuc.toplam_puan,
            aktif_rozet: odulSonuc.aktif_rozet,
            yeni_rozetler: odulSonuc.yeni_rozetler,
            tamamlanan_gorevler: odulSonuc.tamamlanan_gorevler,
            mesaj: odulSonuc.park_xp_siniri
                ? 'Park bildirimi kaydedildi ve 15 dakikalık süre yenilendi. Bu konum için son 24 saatte XP kazandınız.'
                : aiOnayli
                ? `Park noktası AI tarafından doğrulandı, kaydedildi ve +${bazXp} XP${bonusMesajiOlustur(odulSonuc)} kazandınız!`
                : `Park noktası eklendi ve +${bazXp} XP${bonusMesajiOlustur(odulSonuc)} kazandınız!`,
            park_noktasi: parkGuncellikBilgisi(yeniPark),
            park_xp_siniri: Boolean(odulSonuc.park_xp_siniri),
            konum: aiKonum,
            ai_yanit: aiYanit
        });
    } catch (err) {
        geciciDosyaSil(req.file?.path);
        if (err.parkHttpStatus) return res.status(err.parkHttpStatus).json(err.parkYaniti);
        hataKaydet('PARK_EKLE', err, { kullaniciId: req.kullanici?.id });
        return res.status(500).json({ hata: 'Park noktası kaydedilemedi.', detay: err.message });
    }
});

app.get('/api/park/gecmisim', tokenDogrula, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, bildiren_kullanici_id, fotograf_url, enlem, boylam, allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi, guncellenme_tarihi
             FROM park_noktalari WHERE bildiren_kullanici_id = $1 ORDER BY olusturulma_tarihi DESC LIMIT 50`,
            [req.kullanici.id]
        );
        res.json(rows.map(parkGuncellikBilgisi));
    } catch (err) {
        hataKaydet('PARK_GECMISIM', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.get('/api/park/:id', finalRoutes.gps(), async (req, res) => {
    try {
        if (!/^\d+$/.test(req.params.id)) {
            return res.status(400).json({ hata: 'Geçersiz park ID.' });
        }
        const { rows } = await pool.query(
            `SELECT id, bildiren_kullanici_id, fotograf_url, enlem, boylam, allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi, guncellenme_tarihi
             FROM park_noktalari WHERE id = $1`,
            [req.params.id]
        );
        if (rows.length === 0) return res.status(404).json({ hata: 'Park noktası bulunamadı.' });
        await finalParkla.inside(pool,{lat:Number(rows[0].enlem),lng:Number(rows[0].boylam)});
        res.json(parkGuncellikBilgisi(rows[0]));
    } catch (err) {
        if (err.parkHttpStatus) return res.status(err.parkHttpStatus).json(err.parkYaniti);
        hataKaydet('PARK_DETAY', err);
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/park/oyla', tokenDogrula, finalRoutes.gps(true), async (req, res) => {
    let client;
    let transaction = false;
    try {
        const { oy_tipi } = req.body;
        const park_id = String(req.body.park_id ?? '');
        const kullaniciId = req.kullanici.id;

        if (!/^[1-9][0-9]{0,9}$/.test(park_id) || !['artik_dolu', 'hala_bos'].includes(oy_tipi)) {
            return res.status(400).json({ hata: 'Geçerli park_id ve oy_tipi (hala_bos / artik_dolu) gönderin.' });
        }

        await dbHazirBekle();
        client = await pool.connect();
        await client.query('BEGIN');
        transaction = true;
        const PARKLA_OY_TX_V1 = 7130615;
        await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [PARKLA_OY_TX_V1]);
        const parkKontrol = await client.query(
            `SELECT p.id, p.bildiren_kullanici_id, p.guncel_guven_skoru, p.olusturulma_tarihi, p.guncellenme_tarihi, p.durum,
                    p.enlem, p.boylam, COALESCE(k.guvenilirlik_puani, 50) AS bildiren_itibar
             FROM park_noktalari p
             JOIN kullanicilar k ON k.id = p.bildiren_kullanici_id
             WHERE p.id = $1 FOR UPDATE OF p`,
            [park_id]
        );
        if (parkKontrol.rows.length === 0) return res.status(404).json({ hata: 'Park noktası bulunamadı.' });

        const park = parkKontrol.rows[0];
        await finalParkla.inside(client,{lat:Number(park.enlem),lng:Number(park.boylam)});
        if (finalParkla.meters(req.parklaGPS,{lat:Number(park.enlem),lng:Number(park.boylam)})>100) return res.status(403).json({hata:'Oy vermek için park noktasına 100 metre yaklaşın.',kod:'PARK_UZAK'});
        if (!parkGuncellikBilgisi(park).is_fresh) {
            return res.status(409).json({ hata: 'Bu park bildiriminin aktif süresi doldu.', kod: 'PARK_SURESI_DOLDU' });
        }
        if (String(park.bildiren_kullanici_id) === String(kullaniciId)) {
            return res.status(403).json({ hata: 'Kendi park bildiriminize oy veremezsiniz.' });
        }

        const oncekiOy = await client.query(
            'SELECT id FROM dogrulama_oylari WHERE park_id = $1 AND oy_veren_kullanici_id = $2',
            [park_id, kullaniciId]
        );
        if (oncekiOy.rows.length > 0) {
            return res.status(409).json({ hata: 'Bu park noktasına zaten oy verdiniz.' });
        }

        await client.query(
            'INSERT INTO dogrulama_oylari (park_id, oy_veren_kullanici_id, oy_tipi) VALUES ($1, $2, $3)',
            [park_id, kullaniciId, oy_tipi]
        );

        const oySayilari = await client.query(
            `SELECT 
                COUNT(*) FILTER (WHERE oy_tipi = 'hala_bos')::INT AS bos_oy,
                COUNT(*) FILTER (WHERE oy_tipi = 'artik_dolu')::INT AS dolu_oy
             FROM dogrulama_oylari WHERE park_id = $1`,
            [park_id]
        );

        const bosOy = oySayilari.rows[0].bos_oy;
        const doluOy = oySayilari.rows[0].dolu_oy;
        const gecenDakika = Math.max(0, Math.round((Date.now() - new Date(park.guncellenme_tarihi || park.olusturulma_tarihi).getTime()) / 60000));

        let guncelGuvenSkoru = Math.min(100, Math.max(0, Number(park.guncel_guven_skoru ?? 50) + (oy_tipi === 'hala_bos' ? 5 : -20)));

        try {
            const { data: aiGuvenYanit } = await axios.post(AI_BASE_URL + '/calculate-spot-confidence', {
                initial_ai_confidence: Math.max(0, Math.min(1, (park.guncel_guven_skoru || 70) / 100)),
                elapsed_minutes: gecenDakika,
                still_empty_votes: bosOy,
                now_occupied_votes: doluOy,
                reporter_trust_score: Math.max(0, Math.min(1, park.bildiren_itibar / 100))
            }, { timeout: 4000 });

            const hamSkor = aiGuvenYanit?.confidence ?? aiGuvenYanit?.spot_confidence ?? aiGuvenYanit?.score;
            if (typeof hamSkor === 'number') {
                guncelGuvenSkoru = hamSkor <= 1 ? Math.round(hamSkor * 100) : Math.round(hamSkor);
                guncelGuvenSkoru = Math.max(0, Math.min(100, guncelGuvenSkoru));
            }
        } catch (aiErr) {
            hataKaydet('AI_SPOT_CONFIDENCE_FALLBACK', aiErr, { parkId: park_id });
        }

        if (!parkGuncellikBilgisi(park).is_fresh) throw finalParkla.problem(409,'PARK_SURESI_DOLDU','Park bildiriminin suresi doldu.');
        if (oy_tipi === 'artik_dolu') {
            await client.query(
                "UPDATE park_noktalari SET durum = 'dolu', guncel_guven_skoru = $1 WHERE id = $2 AND durum IN ('bos','dolu')",
                [guncelGuvenSkoru, park_id]
            );
        } else {
            await client.query(
                "UPDATE park_noktalari SET guncel_guven_skoru = $1 WHERE id = $2 AND durum IN ('bos','dolu')",
                [guncelGuvenSkoru, park_id]
            );

        }

        const odulSonuc = await islemOdulVeGorevIsle(
            kullaniciId,
            [{ puan: 5, aciklama: 'Park durumu oylaması', tekilAnahtar: `PARK_OY_${park_id}_${kullaniciId}` }],
            ['park_oyla'], null, client
        );
        if (!parkGuncellikBilgisi(park).is_fresh) throw finalParkla.problem(409,'PARK_SURESI_DOLDU','Park bildiriminin suresi doldu.');
        await client.query('COMMIT');
        transaction = false;
        const v = odulSonuc.bildirimVerisi;
        if (v) kazanimBildirimiGonder(kullaniciId,v.temelXp,v.gorevSonuc,v.rozetSonuc,v.gorevOlaylari);
        if (oy_tipi === 'hala_bos') void kullaniciItibariGuncelle(park.bildiren_kullanici_id);

        if (odulSonuc.eklendi) {
            void kullaniciyaBildirimGonder(
                park.bildiren_kullanici_id,
                oy_tipi === 'artik_dolu'
                    ? 'Park noktan için yeni durum oyu'
                    : 'Park bildirimin oy aldı',
                oy_tipi === 'artik_dolu'
                    ? 'Bir kullanıcı park noktasının artık dolu olduğunu belirtti.'
                    : 'Bir kullanıcı park noktasının hâlâ boş olduğunu belirtti.',
                {
                    tip: 'park_oy',
                    ekran: 'park_detay',
                    park_id,
                    oy_tipi
                }
            );
        }

        res.json({
            mesaj: `Oyunuz kaydedildi ve +${odulSonuc.temel_xp} XP${bonusMesajiOlustur(odulSonuc)} kazandınız!`,
            kazanilan_xp: odulSonuc.toplam_kazanilan_xp,
            temel_xp: odulSonuc.temel_xp,
            gorev_bonus_xp: odulSonuc.gorev_bonus_xp,
            rozet_bonus_xp: odulSonuc.rozet_bonus_xp,
            toplam_puan: odulSonuc.toplam_puan,
            aktif_rozet: odulSonuc.aktif_rozet,
            yeni_rozetler: odulSonuc.yeni_rozetler,
            tamamlanan_gorevler: odulSonuc.tamamlanan_gorevler,
            guncel_guven_skoru: guncelGuvenSkoru
        });
    } catch (err) {
        if (transaction) { await client.query('ROLLBACK').catch(() => {}); transaction = false; }
        if (err.parkHttpStatus) return res.status(err.parkHttpStatus).json(err.parkYaniti);
        hataKaydet('PARK_OYLA', err, { kullaniciId: req.kullanici.id });
        res.status(400).json({ hata: 'Oy kaydedilemedi.', detay: err.message });
    } finally {
        if (transaction) await client.query('ROLLBACK').catch(() => {});
        if (client) client.release();
    }
});

// ================= LİDERLİK VE İSTATİSTİK =================

app.get(['/api/liderlik-tablosu','/api/liderlik-tablosu/tum-zamanlar'], async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT id, ad_soyad, profil_fotografi_url, toplam_puan, rozet 
            FROM kullanicilar 
            ORDER BY toplam_puan DESC NULLS LAST, id ASC 
            LIMIT 10;
        `);
        res.json(rows);
    } catch (hata) {
        hataKaydet('LIDERLIK_GENEL', hata);
        res.status(500).json({ hata: 'Liderlik tablosu alınamadı.' });
    }
});

app.get('/api/liderlik-tablosu/aylik', finalRoutes.ranking('month'));

app.get('/api/hesap/istatistik', tokenDogrula, async (req, res) => {
    try {
        await dbHazirBekle();
        const { rows } = await pool.query(`
            SELECT id, ad_soyad, toplam_puan, rozet, guvenilirlik_puani, telefon_gercek_dogrulama_tarihi, telefon_demo_dogrulandi,
                   (SELECT COUNT(*) + 1 FROM kullanicilar k2 WHERE COALESCE(k2.toplam_puan, 0) > COALESCE(k1.toplam_puan, 0)) AS siralama,
                   (SELECT COUNT(*)::INT FROM parkla_bildirimler b WHERE b.kullanici_id=k1.id) AS basarili_park_bildirimi_sayisi,
                   (SELECT COUNT(*)::INT FROM parkla_bildirimler b WHERE b.kullanici_id=k1.id AND b.xp>0) AS yeni_xp_kazandiran_bildirim_sayisi
            FROM kullanicilar k1
            WHERE id = $1
        `, [req.kullanici.id]);
        res.json(rows[0]);
    } catch (err) {
        hataKaydet('HESAP_ISTATISTIK', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

// ================= FOTOĞRAF VE İSPARK =================

app.post('/api/fotograf-yukle', tokenDogrula, upload.single('fotograf'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ hata: 'Lütfen bir fotoğraf seçin.' });

        const sonuc = await cloudinary.uploader.upload(req.file.path, {
            folder: 'akilli_park_fotograflar',
            timeout: 15000
        });

        geciciDosyaSil(req.file.path);
        res.json({ mesaj: 'Fotoğraf başarıyla buluta yüklendi!', fotograf_url: sonuc.secure_url });
    } catch (hata) {
        geciciDosyaSil(req.file?.path);
        hataKaydet('FOTOGRAF_YUKLE', hata, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: 'Yükleme başarısız oldu.', detay: hata.message });
    }
});


const PARKLA_ISPARK_ARAC_V1 = {
    '2216': 'https://ispark.istanbul/park/7050CDC7-D5E8-42B4-A1E9-4CA4B441FF6E',
    '1189': 'https://ispark.istanbul/park/31BBC9AC-7CBB-4447-8D4B-F53DA7522995',
    '2448': 'https://ispark.istanbul/park/489CC7A9-4855-4088-A2CF-C41C3CD24B2B'
};


const PARKLA_ISPARK_MOTO_V1 = {
    '1568': '2D37EA9B-D3D9-477B-AD07-BFD491684C56',
    '175': '4A8BAC60-D89F-4CDB-9FB1-B5F3569EB48A',
    '1871': 'DF5F50FF-0336-4242-83DC-ACE94D9DD619',
    '1521': 'FCAB012B-825C-46E8-AF69-1166FFED0548',
    '856': '6328E9EA-1A76-4461-A1DC-854CFB197145',
    '1857': '0EA7D111-707D-4138-83CC-FAC20C969404',
    '2147': '07F3B38C-BB91-46B3-92F0-3B2A059E2390',
    '1289': '542FC350-9D2D-4FAC-80B1-B439B2FE7FCB',
    '1362': '24C9DB0E-3FFD-4B02-BCBF-9158C0F9E05E',
    '1364': 'E73EC0E4-B7A3-446C-A984-EA730CF4A475',
    '2441': '16E250D6-1EDF-46B3-A980-81464292DE3F'
};

function isparkAracFiltresi(req) {
    const raw = req.query.vehicle_type ?? req.query.arac_tipi ?? req.query.arac_turu;

    if (raw === undefined || raw === '') return null;
    if (typeof raw !== 'string') return false;

    const t = raw.trim().toLowerCase().replace(/\u0307/g, '');

    if (['all','tum','tüm','car','otomobil'].includes(t)) return null;

    if (['motorcycle','motorbike','motor','moto','motosiklet','scooter','motorcycle_scooter'].includes(t)) {
        return Object.keys(PARKLA_ISPARK_MOTO_V1);
    }

    if (['truck','kamyon','commercial','ticari','ticari_arac','ticari_araç','ticari araç','van','pickup','kamyonet','minibus','minibüs','tir','tır','heavy_truck'].includes(t)) {
        return Object.keys(PARKLA_ISPARK_ARAC_V1);
    }

    return false;
}

function isparkAracBilgisi(row) {
    const id = String(row.ispark_id);
    const heavy = PARKLA_ISPARK_ARAC_V1[id];
    const moto = PARKLA_ISPARK_MOTO_V1[id];

    return {
        ...row,
        verified_vehicle_types: [
            ...(heavy ? ['truck','commercial','van','minibus','tir'] : []),
            ...(moto ? ['motorcycle'] : [])
        ],
        vehicle_type_source: heavy || (moto ? 'https://ispark.istanbul/park/' + moto : null),
        vehicle_specific_availability: false
    };
}


let parklaIsparkRetryAt = 0;
let parklaIsparkSavedAt = 0;

function parklaIsparkMap(p) {
    return {
        ispark_id: Number(p.parkID),
        otopark_adi: p.parkName,
        ilce: p.district,
        enlem: parseFloat(p.lat),
        boylam: parseFloat(p.lng),
        kapasite: p.capacity,
        bos_kapasite: p.emptyCapacity
    };
}

async function parklaIsparkSave(data) {
    const now = Date.now();
    if(now - parklaIsparkSavedAt < 60000) return;

    const rows = data.map(parklaIsparkMap).filter(p =>
        Number.isSafeInteger(p.ispark_id) &&
        p.ispark_id > 0 &&
        p.otopark_adi &&
        Number.isFinite(p.enlem) &&
        Number.isFinite(p.boylam) &&
        Math.abs(p.enlem) <= 90 &&
        Math.abs(p.boylam) <= 180
    ).map(p => ({...p, bos_kapasite:null}));

    if(!rows.length) return;
    parklaIsparkSavedAt = now;

    try {
        await pool.query(
            "CREATE TABLE IF NOT EXISTS parkla_ispark_liste_yedek (id INTEGER PRIMARY KEY,kayitlar JSONB NOT NULL,alinma_tarihi TIMESTAMPTZ NOT NULL)"
        );

        await pool.query(
            "INSERT INTO parkla_ispark_liste_yedek (id,kayitlar,alinma_tarihi) VALUES (1,$1::jsonb,$2) ON CONFLICT (id) DO UPDATE SET kayitlar=EXCLUDED.kayitlar,alinma_tarihi=EXCLUDED.alinma_tarihi WHERE parkla_ispark_liste_yedek.alinma_tarihi <= EXCLUDED.alinma_tarihi",
            [JSON.stringify(rows),new Date(now)]
        );
    } catch(e) {
        parklaIsparkSavedAt = 0;
        hataKaydet('ISPARK_YEDEK_YAZMA',e);
    }
}

app.get('/api/otoparklar/ispark', finalRoutes.gps(), async (req,res) => {
    const ids = isparkAracFiltresi(req);

    if(ids === false)
        return res.status(400).json({hata:'Gecersiz arac tipi.'});

    res.set('Cache-Control','no-store');

    if(Date.now() >= parklaIsparkRetryAt) {
        try {
            const response = await axios.get(
                'https://api.ibb.gov.tr/ispark/Park',
                {timeout:4000}
            );

            if(!Array.isArray(response.data) || !response.data.length)
                throw new Error('Gecersiz ISPARK yaniti');

            const now = new Date().toISOString();

            const rows = response.data
                .filter(p => !ids || ids.includes(String(p.parkID)))
                .slice(0,30)
                .map(parklaIsparkMap);

            parklaIsparkRetryAt = 0;

            parklaIsparkSave(response.data)
                .catch(e => hataKaydet('ISPARK_YEDEK_YAZMA',e));

            return res.json(rows.map(p => {
                const known = p.bos_kapasite != null &&
                    p.bos_kapasite !== '' &&
                    Number.isFinite(Number(p.bos_kapasite)) &&
                    Number(p.bos_kapasite) >= 0;

                return isparkAracBilgisi({
                    ...p,
                    bos_kapasite: known ? p.bos_kapasite : null,
                    data_source:'live',
                    is_stale:false,
                    last_updated_at:now,
                    availability_known:known
                });
            }));

        } catch(e) {
            parklaIsparkRetryAt = Date.now() + 60000;
            hataKaydet('ISPARK_LISTE',e);
        }
    }

    try {
        const {rows} = await pool.query(
            'SELECT kayitlar,alinma_tarihi FROM parkla_ispark_liste_yedek WHERE id=1'
        );

        if(!rows.length ||
           !Array.isArray(rows[0].kayitlar) ||
           !rows[0].kayitlar.length)
            return res.status(503).json({
                hata:'ISPARK verileri gecici olarak alinamiyor.'
            });

        const result = rows[0].kayitlar
            .filter(p => !ids || ids.includes(String(p.ispark_id)))
            .slice(0,30)
            .map(p => isparkAracBilgisi({
                ...p,
                ispark_id:Number(p.ispark_id),
                bos_kapasite:null,
                data_source:'cache',
                is_stale:true,
                last_updated_at:rows[0].alinma_tarihi,
                availability_known:false
            }));

        console.log('ISPARK_YEDEK_OKUMA',result.length);
        return res.json(result);

    } catch(e) {
        hataKaydet('ISPARK_YEDEK_OKUMA',e);
        return res.status(503).json({
            hata:'ISPARK verileri gecici olarak alinamiyor.'
        });
    }
});


// ================= FAVORİ OTOPARKLAR =================

app.get('/api/favoriler', tokenDogrula, async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT f.id AS favori_id, f.eklenme_tarihi, o.id AS otopark_id, o.ispark_id, o.otopark_adi, o.ilce, o.kapasite, o.bos_kapasite
            FROM favori_otoparklar f
            JOIN otoparklar o ON o.id = f.otopark_id
            WHERE f.kullanici_id = $1
            ORDER BY f.eklenme_tarihi DESC;
        `, [req.kullanici.id]);
        res.json(rows);
    } catch (err) {
        hataKaydet('FAVORI_LISTELE', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/favoriler', tokenDogrula, finalRoutes.gps(true), async (req, res) => {
    try {
        const { otopark_id } = req.body;
        if (!otopark_id) return res.status(400).json({ hata: 'otopark_id zorunludur.' });

        const otoparkKontrol = await pool.query(
            'SELECT id FROM otoparklar WHERE id = $1 OR ispark_id = $1 LIMIT 1',
            [otopark_id]
        );
        if (otoparkKontrol.rows.length === 0) {
            return res.status(404).json({ hata: 'Otopark bulunamadı.' });
        }

        const gercekOtoparkId = otoparkKontrol.rows[0].id;
        const { rows } = await pool.query(
            `INSERT INTO favori_otoparklar (kullanici_id, otopark_id)
             VALUES ($1, $2)
             ON CONFLICT (kullanici_id, otopark_id) DO NOTHING
             RETURNING *;`,
            [req.kullanici.id, gercekOtoparkId]
        );
        res.status(201).json({ mesaj: 'Otopark favorilere eklendi.', favori: rows[0] || { kullanici_id: req.kullanici.id, otopark_id: gercekOtoparkId } });
    } catch (err) {
        hataKaydet('FAVORI_EKLE', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.delete('/api/favoriler/:otopark_id', tokenDogrula, async (req, res) => {
    try {
        const { rowCount } = await pool.query(
            'DELETE FROM favori_otoparklar WHERE kullanici_id = $1 AND otopark_id = $2',
            [req.kullanici.id, req.params.otopark_id]
        );
        if (rowCount === 0) return res.status(404).json({ hata: 'Favori kaydı bulunamadı.' });
        res.json({ mesaj: 'Otopark favorilerden çıkarıldı.' });
    } catch (err) {
        hataKaydet('FAVORI_SIL', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

// ================= KONUMA GÖRE EN YAKIN İSPARK =================

app.get('/api/otoparklar/yakin', finalRoutes.gps(), async (req, res) => {
    try {
        const ids = isparkAracFiltresi(req);
        if (ids === false) return res.status(400).json({hata:'Gecersiz arac tipi.'});
        const { lat, lng, mesafe = 5000 } = req.query;
        const {lat:enlem,lng:boylam} = req.parklaGPS;
        if (!koordinatGecerliMi(enlem, boylam)) {
            return res.status(400).json({ hata: 'Geçerli lat (-90..90) ve lng (-180..180) değerleri gönderin.' });
        }

        const { rows } = await pool.query(`
            SELECT id, ispark_id, otopark_adi, ilce, kapasite, bos_kapasite,
                   guncellenme_tarihi,
                   ST_Y(konum::geometry) AS enlem,
                   ST_X(konum::geometry) AS boylam,
                   ROUND(ST_Distance(konum::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography)) AS mesafe_metre
            FROM otoparklar
            WHERE EXISTS (SELECT 1 FROM parkla_il_siniri b WHERE ST_Covers(b.geom,otoparklar.konum::geometry))
              AND ($4::text[] IS NULL OR ispark_id::text = ANY($4::text[]))
              AND ST_DWithin(konum::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
            ORDER BY mesafe_metre ASC
            LIMIT 20;
        `, [boylam, enlem, parseInt(mesafe, 10) || 5000, ids]);

        res.json(rows.map(isparkAracBilgisi));
    } catch (err) {
        hataKaydet('OTOPARK_YAKIN', err);
        res.status(500).json({ hata: 'Yakındaki otoparklar alınamadı.', detay: err.message });
    }
});

app.get('/api/otoparklar/:id/durum', finalRoutes.gps(), async (req, res) => {
    try {
        if (!/^\d+$/.test(req.params.id)) {
            return res.status(400).json({ hata: 'Geçersiz otopark ID.' });
        }

        const { rows } = await pool.query(`
            SELECT id, ispark_id, otopark_adi, ilce, kapasite, bos_kapasite, guncellenme_tarihi,
                   ST_Y(konum::geometry) AS enlem,
                   ST_X(konum::geometry) AS boylam
            FROM otoparklar
            WHERE id = $1 OR ispark_id = $1
            LIMIT 1;
        `, [req.params.id]);

        if (rows.length === 0) {
            return res.status(404).json({ hata: 'Otopark bulunamadı.' });
        }

        const o = rows[0];
        await finalParkla.inside(pool,{lat:Number(o.enlem),lng:Number(o.boylam)});
        const sonGuncellemeDate = o.guncellenme_tarihi ? new Date(o.guncellenme_tarihi) : new Date();
        const sonGuncellemeIso = sonGuncellemeDate.toISOString().replace(/\.\d{3}Z$/, 'Z');
        const bosSayi = Number(o.bos_kapasite ?? 0);

        const aiIstek = {
            lot_id: String(o.ispark_id ?? o.id),
            name: o.otopark_adi,
            latitude: Number(o.enlem),
            longitude: Number(o.boylam),
            available_spots: bosSayi,
            last_updated_at: sonGuncellemeIso
        };

        try {
            const aiDurum = await aiJsonGonder('/format-parking-lot-status', aiIstek);
            return res.json({
                otopark_id: o.id,
                ispark_id: o.ispark_id,
                name: o.otopark_adi,
                latitude: aiIstek.latitude,
                longitude: aiIstek.longitude,
                available_spots: bosSayi,
                last_updated_at: sonGuncellemeIso,
                ...aiDurum
            });
        } catch (aiErr) {
            hataKaydet('AI_OTOPARK_DURUM_FORMAT', aiErr, { otoparkId: o.id });
            const gecenDakika = Math.max(0, Math.round((Date.now() - sonGuncellemeDate.getTime()) / 60000));
            const suresiDolmus = gecenDakika > 120;
            const durum = suresiDolmus ? 'EXPIRED' : (bosSayi > 0 ? 'AVAILABLE' : 'FULL');
            return res.json({
                otopark_id: o.id,
                ispark_id: o.ispark_id,
                name: o.otopark_adi,
                latitude: aiIstek.latitude,
                longitude: aiIstek.longitude,
                available_spots: bosSayi,
                last_updated_at: sonGuncellemeIso,
                status: durum,
                spot_confidence: null,
                elapsed_minutes: gecenDakika,
                updated_text: `${gecenDakika} dk önce güncellendi`,
                display_label: durum === 'AVAILABLE' ? `${bosSayi} boş yer` : (durum === 'FULL' ? 'Dolu' : 'Güncel değil'),
                is_fresh: !suresiDolmus,
                is_expired: suresiDolmus,
                notification_message: durum === 'AVAILABLE' ? `${o.otopark_adi} otoparkında ${bosSayi} boş yer var.` : `${o.otopark_adi} durumu: ${durum}`,
                ai_fallback: true
            });
        }
    } catch (err) {
        if (err.parkHttpStatus) return res.status(err.parkHttpStatus).json(err.parkYaniti);
        hataKaydet('OTOPARK_DURUM', err);
        res.status(500).json({ hata: 'Otopark durumu alınamadı.', detay: err.message });
    }
});

// ================= ROZET, GÖREV VE KAZANIM SİSTEMİ =================

app.get('/api/hesap/rozetlerim', tokenDogrula, async (req, res) => {
    try {
        const veri = await kullaniciKazanimlariGetir(req.kullanici.id);
        res.json({
            toplam_puan: veri.toplam_puan,
            aktif_rozet: veri.aktif_rozet,
            yeni_rozetler: veri.yeni_rozetler,
            rozet_bonus_xp: veri.rozet_bonus_xp,
            rozetler: veri.rozetler,
            tum_rozetler: veri.tum_rozetler
        });
    } catch (err) {
        hataKaydet('HESAP_ROZETLERIM', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.get('/api/gorevler', tokenDogrula, async (req, res) => {
    try {
        const veri = await kullaniciKazanimlariGetir(req.kullanici.id);
        res.json({
            toplam_puan: veri.toplam_puan,
            aktif_rozet: veri.aktif_rozet,
            donemler: veri.donemler,
            gunluk_gorevler: veri.gunluk_gorevler,
            haftalik_gorevler: veri.haftalik_gorevler,
            gorevler: veri.gorevler
        });
    } catch (err) {
        hataKaydet('GOREVLER_LISTELE', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.get('/api/hesap/kazanimlar', tokenDogrula, async (req, res) => {
    try {
        const veri = await kullaniciKazanimlariGetir(req.kullanici.id);
        res.json(veri);
    } catch (err) {
        hataKaydet('HESAP_KAZANIMLAR', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

// ================= YEDEKLEME VE ZAMANLANMIŞ GÖREVLER =================

app.get('/api/sistem/yedek', async (req, res) => {
    const adminAnahtari = process.env.ADMIN_API_KEY;
    const gelenAnahtar = req.headers['x-admin-key'];

    if (!adminAnahtari) {
        return res.status(403).json({ hata: 'Yedekleme uç noktası devre dışı.' });
    }

    const beklenenBuf = Buffer.from(adminAnahtari, 'utf8');
    const gelenBuf = Buffer.from(String(gelenAnahtar || ''), 'utf8');
    if (beklenenBuf.length !== gelenBuf.length || !crypto.timingSafeEqual(beklenenBuf, gelenBuf)) {
        return res.status(403).json({ hata: 'Bu işlem için yetkiniz yok.' });
    }

    try {
        await dbHazirBekle();
        const [kullanicilar, araclar, parkNoktalari, rozetTanimlari, gorevTanimlari, gorevIlerleme] = await Promise.all([
            pool.query('SELECT id, ad_soyad, email, telefon, telefon_dogrulandi, toplam_puan, guvenilirlik_puani, rozet, eposta_dogrulandi, ehliyet_dogrulandi, kvkk_onay_tarihi, kvkk_surum FROM kullanicilar'),
            pool.query('SELECT * FROM araclar'),
            pool.query('SELECT id, bildiren_kullanici_id, fotograf_url, enlem, boylam, allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi FROM park_noktalari'),
            pool.query('SELECT * FROM rozet_tanimlari ORDER BY sira ASC'),
            pool.query('SELECT * FROM gorev_tanimlari ORDER BY donem ASC, sira ASC'),
            pool.query('SELECT * FROM kullanici_gorev_ilerleme ORDER BY id ASC')
        ]);

        res.json({
            yedek_tarihi: new Date().toISOString(),
            tablolar: {
                kullanicilar: kullanicilar.rows,
                araclar: araclar.rows,
                park_noktalari: parkNoktalari.rows,
                rozet_tanimlari: rozetTanimlari.rows,
                gorev_tanimlari: gorevTanimlari.rows,
                kullanici_gorev_ilerleme: gorevIlerleme.rows
            }
        });
    } catch (err) {
        hataKaydet('SISTEM_YEDEK', err);
        res.status(500).json({ hata: 'Yedek alınamadı.', detay: err.message });
    }
});

cron.schedule('* * * * *', async () => {
    try {
        const sonuc = await pool.query(
            `UPDATE park_noktalari 
             SET durum = 'suresi_doldu'
             WHERE durum IN ('bos', 'dolu') AND COALESCE(guncellenme_tarihi, olusturulma_tarihi) <= NOW() - ($1::INT * INTERVAL '1 minute')`,
            [AKTIF_NOKTA_DAKIKA]
        );
        if (sonuc.rowCount > 0) {
            console.log(`${sonuc.rowCount} adet eski park bildirimi süresi doldu olarak güncellendi.`);
        }
    } catch (err) {
        hataKaydet('CRON_PARK_SURE_DOLUMU', err);
    }
});

cron.schedule('0 * * * *', async () => {
    console.log('İSPARK verileri güncelleniyor...');
    try {
        const response = await axios.get('https://api.ibb.gov.tr/ispark/Park', { timeout: 15000 });
        await parklaIsparkSave(response.data);
        for (const park of response.data) {
            await pool.query(
                `INSERT INTO otoparklar (ispark_id, otopark_adi, ilce, kapasite, bos_kapasite, konum, guncellenme_tarihi)
                 VALUES ($1, $2, $3, $4, $5, ST_SetSRID(ST_MakePoint($6, $7), 4326), CURRENT_TIMESTAMP)
                 ON CONFLICT (ispark_id) 
                 DO UPDATE SET bos_kapasite = EXCLUDED.bos_kapasite, guncellenme_tarihi = CURRENT_TIMESTAMP;`,
                [park.parkID, park.parkName, park.district, park.capacity, park.emptyCapacity, park.lng, park.lat]
            );
        }
        console.log('İSPARK verileri güncellendi!');
    } catch (error) {
        hataKaydet('CRON_ISPARK_GUNCELLEME', error);
    }
});

// ================= GENEL HATA VE DOSYA YAKALAYICI =================

app.use((err, req, res, next) => {
    geciciDosyaSil(req.file?.path);
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({ hata: 'Fotoğraf boyutu en fazla 5 MB olabilir.' });
        }
        return res.status(400).json({ hata: `Dosya yükleme hatası: ${err.message}` });
    }
    if (err) {
        hataKaydet('GENEL_SUNUCU_HATASI', err, { yol: req.originalUrl });
        return res.status(400).json({ hata: err.message || 'Sunucu hatası oluştu.' });
    }
    next();
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(`Sunucu http://localhost:${PORT} adresinde çalışıyor...`);
});