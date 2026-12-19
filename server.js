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

const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const AI_BASE_URL = (process.env.AI_SERVICE_URL || 'https://parkla-ai.onrender.com').replace(/\/$/, '');
const AI_TIMEOUT_MS = 60000;
const TEST_SMS_KODU = process.env.TEST_SMS_CODE || '123456';

const AYNI_NOKTA_YARICAP_METRE = 6;
const AYNI_KULLANICI_TEKRAR_DAKIKA = 10;
const AKTIF_NOKTA_DAKIKA = 60;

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
    ssl: { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
});

pool.on('error', (err) => {
    hataKaydet('NEON_POOL_HATASI', err);
});

pool.query('SELECT PostGIS_Version();', async (err, res) => {
    if (err) {
        hataKaydet('NEON_ILK_BAGLANTI', err);
    } else {
        console.log('Bulut Veritabanına (Neon) Başarıyla Bağlanıldı!');
        console.log('Aktif PostGIS Sürümü:', res.rows[0].postgis_version);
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
        console.log(`[TEST MODU] ${aliciEmail} adresine gönderilecek kod (${konu}): ${kod}`);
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
        console.log(`[SMTP YEDEK KOD LOGU] Alıcı: ${aliciEmail} | Konu: ${konu} | Kod: ${kod}`);
        return false;
    }
}

function tokenDogrula(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ hata: 'Erişim reddedildi. Token gerekli.' });

    jwt.verify(token, process.env.JWT_SECRET, (err, kullanici) => {
        if (err) return res.status(403).json({ hata: 'Geçersiz veya süresi dolmuş token.' });
        req.kullanici = kullanici;
        next();
    });
}

// ================= ELA AI MİKROSERVİS YARDIMCILARI =================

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

async function otomatikPuanVeRozetEkle(kullaniciId, puan, aciklama, tekilAnahtar = null) {
    if (tekilAnahtar) {
        const oncekiKayit = await pool.query(
            'SELECT id FROM puan_gecmisi WHERE kullanici_id = $1 AND aciklama LIKE $2',
            [kullaniciId, `%[${tekilAnahtar}]%`]
        );
        if (oncekiKayit.rows.length > 0) {
            return false;
        }
    }

    const sonAciklama = tekilAnahtar ? `${aciklama} [${tekilAnahtar}]` : aciklama;

    await pool.query(
        'INSERT INTO puan_gecmisi (kullanici_id, kazanilan_puan, aciklama) VALUES ($1, $2, $3)',
        [kullaniciId, puan, sonAciklama]
    );

    const guncel = await pool.query(
        'UPDATE kullanicilar SET toplam_puan = COALESCE(toplam_puan, 0) + $1 WHERE id = $2 RETURNING toplam_puan',
        [puan, kullaniciId]
    );

    if (guncel.rows.length > 0) {
        const toplam = guncel.rows[0].toplam_puan;
        let yeniRozet = 'Yeni Sürücü';
        if (toplam >= 500) yeniRozet = 'Park Ustası';
        else if (toplam >= 200) yeniRozet = 'Mahalle Rehberi';
        else if (toplam >= 50) yeniRozet = 'Aktif Kaşif';

        await pool.query('UPDATE kullanicilar SET rozet = $1 WHERE id = $2', [yeniRozet, kullaniciId]);
    }
    return true;
}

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
        const { ad_soyad, email, sifre, telefon, kvkk_surum } = req.body;
        if (!ad_soyad || !email || !sifre) {
            return res.status(400).json({ hata: 'Ad soyad, e-posta ve şifre zorunludur.' });
        }
        if (sifre.length < 6) {
            return res.status(400).json({ hata: 'Şifre en az 6 karakter olmalıdır.' });
        }

        const temizEmail = email.trim().toLowerCase();
        const sifre_hash = await bcrypt.hash(sifre, 10);
        const kod = Math.floor(100000 + Math.random() * 900000).toString();
        const sonGecerlilik = new Date(Date.now() + 15 * 60 * 1000);

        const sonuc = await pool.query(
            `INSERT INTO kullanicilar 
             (ad_soyad, email, sifre_hash, telefon, kvkk_onay_tarihi, kvkk_surum, dogrulama_kodu, dogrulama_kodu_son_gecerlilik) 
             VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, $5, $6, $7) 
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
        const { email, kod } = req.body;
        if (!email || !kod) return res.status(400).json({ hata: 'E-posta ve kod zorunludur.' });

        const sonuc = await pool.query(
            'SELECT id, dogrulama_kodu, dogrulama_kodu_son_gecerlilik FROM kullanicilar WHERE email = $1',
            [email.trim().toLowerCase()]
        );

        if (sonuc.rows.length === 0) return res.status(404).json({ hata: 'Kullanıcı bulunamadı.' });
        const k = sonuc.rows[0];

        const testKoduGecerli = process.env.TEST_EMAIL_CODE && String(kod).trim() === String(process.env.TEST_EMAIL_CODE).trim();
        if (!testKoduGecerli && (k.dogrulama_kodu !== String(kod).trim() || new Date() > new Date(k.dogrulama_kodu_son_gecerlilik))) {
            return res.status(400).json({ hata: 'Kod hatalı veya süresi dolmuş.' });
        }

        await pool.query(
            'UPDATE kullanicilar SET eposta_dogrulandi = TRUE, dogrulama_kodu = NULL WHERE id = $1',
            [k.id]
        );
        res.json({ mesaj: 'E-posta başarıyla doğrulandı!' });
    } catch (err) {
        hataKaydet('AUTH_EPOSTA_DOGRULA', err);
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/auth/sms-gonder', tokenDogrula, hassasIslemLimit, async (req, res) => {
    try {
        const { telefon } = req.body;
        if (!telefon || String(telefon).replace(/\D/g, '').length < 10) {
            return res.status(400).json({ hata: 'Geçerli bir telefon numarası girin (en az 10 hane).' });
        }

        const temizTelefon = String(telefon).trim();
        await pool.query(
            'UPDATE kullanicilar SET telefon = $1, telefon_dogrulandi = FALSE WHERE id = $2',
            [temizTelefon, req.kullanici.id]
        );

        res.json({
            mesaj: 'SMS doğrulama kodu gönderildi. (Test Modu Kodu: 123456)',
            telefon: temizTelefon,
            test_modu: true
        });
    } catch (err) {
        hataKaydet('AUTH_SMS_GONDER', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/auth/sms-dogrula', tokenDogrula, hassasIslemLimit, async (req, res) => {
    try {
        const { telefon, kod } = req.body;
        if (!kod) return res.status(400).json({ hata: 'Doğrulama kodu zorunludur.' });

        if (String(kod).trim() !== TEST_SMS_KODU) {
            return res.status(400).json({ hata: 'SMS doğrulama kodu hatalı.' });
        }

        const sonuc = await pool.query(
            `UPDATE kullanicilar 
             SET telefon = COALESCE($1, telefon), telefon_dogrulandi = TRUE 
             WHERE id = $2 
             RETURNING id, ad_soyad, email, telefon, telefon_dogrulandi`,
            [telefon ? String(telefon).trim() : null, req.kullanici.id]
        );

        res.json({
            mesaj: 'Telefon numaranız başarıyla doğrulandı!',
            kullanici: sonuc.rows[0]
        });
    } catch (err) {
        hataKaydet('AUTH_SMS_DOGRULA', err, { kullaniciId: req.kullanici.id });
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

app.post('/api/auth/oauth', hassasIslemLimit, async (req, res) => {
    try {
        const { provider, id_token, access_token, email, ad_soyad, profil_fotografi_url, kvkk_surum } = req.body;
        const gecerliSaglayicilar = ['google', 'apple', 'facebook'];

        if (!provider || !gecerliSaglayicilar.includes(provider.toLowerCase())) {
            return res.status(400).json({ hata: 'Geçersiz OAuth sağlayıcısı (google, apple, facebook).' });
        }

        let dogrulanmisEmail = email ? email.trim().toLowerCase() : null;
        let dogrulanmisAd = ad_soyad || null;
        let dogrulanmisFoto = profil_fotografi_url || null;

        if (provider.toLowerCase() === 'google') {
            if (!id_token && !access_token) {
                return res.status(400).json({ hata: 'Google doğrulama tokenı gerekli.' });
            }
            const googleUrl = id_token
                ? `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(id_token)}`
                : `https://www.googleapis.com/oauth2/v3/userinfo?access_token=${encodeURIComponent(access_token)}`;

            const googleYanit = await axios.get(googleUrl, { timeout: 8000 });
            if (!googleYanit.data?.email) {
                return res.status(401).json({ hata: 'Google hesabı doğrulanamadı.' });
            }
            dogrulanmisEmail = googleYanit.data.email.toLowerCase();
            dogrulanmisAd = googleYanit.data.name || dogrulanmisAd || dogrulanmisEmail.split('@')[0];
            dogrulanmisFoto = googleYanit.data.picture || dogrulanmisFoto;
        } else if (provider.toLowerCase() === 'facebook') {
            if (!access_token) return res.status(400).json({ hata: 'Facebook access_token gerekli.' });
            const fbYanit = await axios.get(
                `https://graph.facebook.com/me?fields=id,name,email,picture&access_token=${encodeURIComponent(access_token)}`,
                { timeout: 8000 }
            );
            dogrulanmisEmail = (fbYanit.data?.email || dogrulanmisEmail)?.toLowerCase();
            dogrulanmisAd = fbYanit.data?.name || dogrulanmisAd;
            dogrulanmisFoto = fbYanit.data?.picture?.data?.url || dogrulanmisFoto;
        } else if (provider.toLowerCase() === 'apple') {
            if (!id_token) return res.status(400).json({ hata: 'Apple id_token gerekli.' });
            const decodedApple = jwt.decode(id_token);
            dogrulanmisEmail = (decodedApple?.email || dogrulanmisEmail)?.toLowerCase();
        }

        if (!dogrulanmisEmail) {
            return res.status(400).json({ hata: 'Sağlayıcıdan e-posta bilgisi alınamadı.' });
        }

        let kullaniciSorgu = await pool.query('SELECT * FROM kullanicilar WHERE email = $1', [dogrulanmisEmail]);
        let kullanici;

        if (kullaniciSorgu.rows.length === 0) {
            const rastgeleHash = await bcrypt.hash(crypto.randomUUID(), 10);
            const yeniKayit = await pool.query(
                `INSERT INTO kullanicilar 
                 (ad_soyad, email, sifre_hash, profil_fotografi_url, eposta_dogrulandi, kvkk_onay_tarihi, kvkk_surum)
                 VALUES ($1, $2, $3, $4, TRUE, CURRENT_TIMESTAMP, $5)
                 RETURNING *`,
                [
                    dogrulanmisAd || dogrulanmisEmail.split('@')[0],
                    dogrulanmisEmail,
                    rastgeleHash,
                    dogrulanmisFoto,
                    kvkk_surum || 'v1.0'
                ]
            );
            kullanici = yeniKayit.rows[0];
        } else {
            kullanici = kullaniciSorgu.rows[0];
            if (!kullanici.eposta_dogrulandi || (!kullanici.profil_fotografi_url && dogrulanmisFoto)) {
                const guncellenen = await pool.query(
                    `UPDATE kullanicilar 
                     SET eposta_dogrulandi = TRUE,
                         profil_fotografi_url = COALESCE(profil_fotografi_url, $1)
                     WHERE id = $2 RETURNING *`,
                    [dogrulanmisFoto, kullanici.id]
                );
                kullanici = guncellenen.rows[0];
            }
        }

        const token = jwt.sign({ id: kullanici.id, email: kullanici.email }, process.env.JWT_SECRET, { expiresIn: '7d' });

        res.json({
            mesaj: `${provider} ile giriş başarılı!`,
            token,
            kullanici: {
                id: kullanici.id,
                ad_soyad: kullanici.ad_soyad,
                email: kullanici.email,
                telefon: kullanici.telefon,
                telefon_dogrulandi: Boolean(kullanici.telefon_dogrulandi),
                profil_fotografi_url: kullanici.profil_fotografi_url,
                toplam_puan: kullanici.toplam_puan,
                guvenilirlik_puani: kullanici.guvenilirlik_puani,
                rozet: kullanici.rozet,
                eposta_dogrulandi: kullanici.eposta_dogrulandi,
                ehliyet_dogrulandi: kullanici.ehliyet_dogrulandi
            }
        });
    } catch (err) {
        hataKaydet('AUTH_OAUTH', err);
        res.status(401).json({ hata: 'Sosyal giriş doğrulaması başarısız.', detay: err.message });
    }
});

app.post('/api/auth/sifremi-unuttum', hassasIslemLimit, async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) return res.status(400).json({ hata: 'E-posta zorunludur.' });

        const temizEmail = email.trim().toLowerCase();
        const kod = Math.floor(100000 + Math.random() * 900000).toString();
        const sonGecerlilik = new Date(Date.now() + 15 * 60 * 1000);

        const sonuc = await pool.query(
            'UPDATE kullanicilar SET dogrulama_kodu = $1, dogrulama_kodu_son_gecerlilik = $2 WHERE email = $3 RETURNING id',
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

        const testKoduGecerli = process.env.TEST_EMAIL_CODE && String(kod).trim() === String(process.env.TEST_EMAIL_CODE).trim();
        if (!testKoduGecerli && (k.dogrulama_kodu !== String(kod).trim() || new Date() > new Date(k.dogrulama_kodu_son_gecerlilik))) {
            return res.status(400).json({ hata: 'Kod hatalı veya süresi dolmuş.' });
        }

        const yeniHash = await bcrypt.hash(yeni_sifre, 10);
        await pool.query(
            'UPDATE kullanicilar SET sifre_hash = $1, dogrulama_kodu = NULL WHERE id = $2',
            [yeniHash, k.id]
        );
        res.json({ mesaj: 'Şifreniz başarıyla güncellendi!' });
    } catch (err) {
        hataKaydet('AUTH_SIFRE_SIFIRLA', err);
        res.status(500).json({ hata: err.message });
    }
});

// ================= HESAP, EHLİYET VE PROFİL YÖNETİMİ =================

app.put('/api/hesap/profil', tokenDogrula, async (req, res) => {
    try {
        const { ad_soyad, telefon, profil_fotografi_url, kvkk_surum } = req.body;
        const sonuc = await pool.query(
            `UPDATE kullanicilar 
             SET ad_soyad = COALESCE($1, ad_soyad),
                 telefon = COALESCE($2, telefon),
                 telefon_dogrulandi = CASE WHEN $2 IS NOT NULL AND $2 <> COALESCE(telefon, '') THEN FALSE ELSE telefon_dogrulandi END,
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

            await otomatikPuanVeRozetEkle(req.kullanici.id, 20, 'Sürücü belgesi doğrulama bonusu', `EHLIYET_ONAY_${req.kullanici.id}`);
            await kullaniciItibariGuncelle(req.kullanici.id);

            return res.json({
                mesaj: 'Ehliyetiniz başarıyla doğrulandı!',
                ehliyet_dogrulandi: true,
                on_yuz_analiz: onSonuc,
                arka_yuz_analiz: arkaSonuc
            });
        } catch (err) {
            geciciDosyaSil(onDosya?.path);
            geciciDosyaSil(arkaDosya?.path);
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

        const kod = Math.floor(100000 + Math.random() * 900000).toString();
        const dogrulamaToken = jwt.sign(
            { id: req.kullanici.id, yeni_email: temizYeniEmail, kod, amac: 'eposta_degisim' },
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

app.post('/api/hesap/eposta-degistir-onayla', tokenDogrula, async (req, res) => {
    try {
        const { kod, dogrulama_token } = req.body;
        if (!kod || !dogrulama_token) {
            return res.status(400).json({ hata: 'Doğrulama kodu ve token zorunludur.' });
        }

        const cozulmus = jwt.verify(dogrulama_token, process.env.JWT_SECRET);
        const testKoduGecerli = process.env.TEST_EMAIL_CODE && String(kod).trim() === String(process.env.TEST_EMAIL_CODE).trim();
        if (cozulmus.amac !== 'eposta_degisim' || cozulmus.id !== req.kullanici.id || (!testKoduGecerli && cozulmus.kod !== String(kod).trim())) {
            return res.status(400).json({ hata: 'Doğrulama kodu hatalı veya geçersiz.' });
        }

        await pool.query(
            'UPDATE kullanicilar SET email = $1, eposta_dogrulandi = TRUE WHERE id = $2',
            [cozulmus.yeni_email, req.kullanici.id]
        );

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

app.get('/api/park/yakindakiler', async (req, res) => {
    try {
        const { lat, lng, mesafe = 5000 } = req.query;
        const enlem = koordinatSayiyaCevir(lat);
        const boylam = koordinatSayiyaCevir(lng);
        if (!koordinatGecerliMi(enlem, boylam)) {
            return res.status(400).json({ hata: 'Geçerli lat (-90..90) ve lng (-180..180) değerleri gönderin.' });
        }

        const sorgu = `
            SELECT id, bildiren_kullanici_id, fotograf_url, enlem, boylam, 
                   allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi, guncellenme_tarihi,
                   ROUND(ST_Distance(konum, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography)) AS mesafe_metre
            FROM park_noktalari
            WHERE durum = 'bos'
              AND COALESCE(guncellenme_tarihi, olusturulma_tarihi) > NOW() - ($4::INT * INTERVAL '1 minute')
              AND ST_DWithin(konum, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
            ORDER BY mesafe_metre ASC;
        `;

        const sonuc = await pool.query(sorgu, [boylam, enlem, parseInt(mesafe, 10) || 5000, AKTIF_NOKTA_DAKIKA]);
        res.json(sonuc.rows);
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

        if (!req.file && !fotograf_url) {
            return res.status(400).json({ hata: 'Park alanı fotoğrafı zorunludur.' });
        }

        const bildirilenDurum = (durum === 'dolu' || durum === 'occupied') ? 'dolu' : 'bos';
        const beklenenAiDurumu = bildirilenDurum === 'dolu' ? 'occupied' : 'empty';

        // ---- Park noktası bazlı tekrar / durum geçişi kontrolü ----
        let hedefPark = null;
        const parkIdMetin = park_id !== undefined && park_id !== null ? String(park_id).trim() : '';

        if (parkIdMetin !== '') {
            if (!/^\d+$/.test(parkIdMetin)) {
                geciciDosyaSil(req.file?.path);
                return res.status(400).json({ hata: 'Geçersiz park_id formatı.' });
            }
            const parkIdNum = parseInt(parkIdMetin, 10);
            const idSorgu = await pool.query(
                `SELECT id, bildiren_kullanici_id, durum, ai_onayli_mi, guncel_guven_skoru,
                        olusturulma_tarihi, guncellenme_tarihi,
                        ROUND(ST_Distance(konum, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography))::INT AS mesafe_metre
                 FROM park_noktalari
                 WHERE id = $3`,
                [parsedBoylam, parsedEnlem, parkIdNum]
            );
            if (idSorgu.rows.length === 0) {
                geciciDosyaSil(req.file?.path);
                return res.status(404).json({ hata: 'Belirtilen park noktası bulunamadı.' });
            }
            const bulunan = idSorgu.rows[0];
            const sonHareket = bulunan.guncellenme_tarihi || bulunan.olusturulma_tarihi;
            const gecenDk = (Date.now() - new Date(sonHareket).getTime()) / 60000;
            if (['bos', 'dolu'].includes(bulunan.durum) && gecenDk <= AKTIF_NOKTA_DAKIKA) {
                hedefPark = bulunan;
            }
        } else {
            const yakinNoktaSorgu = await pool.query(
                `SELECT id, bildiren_kullanici_id, durum, ai_onayli_mi, guncel_guven_skoru,
                        olusturulma_tarihi, guncellenme_tarihi,
                        ROUND(ST_Distance(konum, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography))::INT AS mesafe_metre
                 FROM park_noktalari
                 WHERE durum IN ('bos', 'dolu')
                   AND COALESCE(guncellenme_tarihi, olusturulma_tarihi) > NOW() - ($4::INT * INTERVAL '1 minute')
                   AND ST_DWithin(konum, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
                 ORDER BY mesafe_metre ASC, COALESCE(guncellenme_tarihi, olusturulma_tarihi) DESC
                 LIMIT 1`,
                [parsedBoylam, parsedEnlem, AYNI_NOKTA_YARICAP_METRE, AKTIF_NOKTA_DAKIKA]
            );
            if (yakinNoktaSorgu.rows.length > 0) {
                hedefPark = yakinNoktaSorgu.rows[0];
            }
        }

        const durumDegisikligiMi = Boolean(hedefPark && hedefPark.durum !== bildirilenDurum);

        if (hedefPark && !durumDegisikligiMi) {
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
            const hazirMime = req.file.mimetype;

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

            console.log('Yeni Park AI Analiz Yanıtı:', JSON.stringify(aiYanit));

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
                if (koordinatGecerliMi(aiLat, aiLng)) {
                    kayitEnlem = aiLat;
                    kayitBoylam = aiLng;
                }
            }

            const aiStatus = String(aiYanit?.status || aiYanit?.decision || '').toUpperCase();
            const reddedildiMi =
                aiStatus === 'REJECTED' ||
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
            const hamGuven = aiYanit?.confidence ?? aiYanit?.spot_confidence ?? aiYanit?.score;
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

        // ---- Mevcut park noktası durum güncellemesi (UPDATE) ----
        if (durumDegisikligiMi && hedefPark) {
            const guncelSonuc = await pool.query(
                `UPDATE park_noktalari
                 SET fotograf_url = $1,
                     allowed_vehicles = $2,
                     guncel_guven_skoru = $3,
                     ai_onayli_mi = $4,
                     durum = $5,
                     guncellenme_tarihi = CURRENT_TIMESTAMP
                 WHERE id = $6
                 RETURNING id, bildiren_kullanici_id, fotograf_url, enlem, boylam, allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi, guncellenme_tarihi`,
                [fotograf_url, aracTurleri, guvenSkoru, aiOnayli, bildirilenDurum, hedefPark.id]
            );

            const guncelPark = guncelSonuc.rows[0];
            const ayniKullaniciMi = Number(hedefPark.bildiren_kullanici_id) === Number(kullaniciId);
            let kazanilanXp = 0;
            let mesaj = `Park noktası ${bildirilenDurum} olarak doğrulandı ve güncellendi.`;

            if (!ayniKullaniciMi) {
                const odulVerildiMi = await otomatikPuanVeRozetEkle(
                    kullaniciId,
                    5,
                    'Park noktası durum güncellemesi',
                    `PARK_GUNCELLE_${hedefPark.id}_${kullaniciId}`
                );
                if (odulVerildiMi) {
                    kazanilanXp = 5;
                    mesaj = `Park noktası ${bildirilenDurum} olarak doğrulandı, güncellendi ve +5 XP kazandınız!`;
                } else {
                    mesaj = `Park noktası ${bildirilenDurum} olarak doğrulandı ve güncellendi. (Bu nokta için güncelleme XP'si daha önce alındı.)`;
                }
            }

            await kullaniciItibariGuncelle(kullaniciId);

            return res.status(200).json({
                islem: 'durum_guncellendi',
                onceki_durum: hedefPark.durum,
                yeni_durum: bildirilenDurum,
                kazanilan_xp: kazanilanXp,
                mesaj,
                park_noktasi: guncelPark,
                konum: aiKonum,
                ai_yanit: aiYanit
            });
        }

        // ---- Yeni park noktası kaydı (INSERT) ----
        const sorgu = `
            INSERT INTO park_noktalari (bildiren_kullanici_id, fotograf_url, konum, enlem, boylam, allowed_vehicles, guncel_guven_skoru, ai_onayli_mi, durum)
            VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $4, $3, $5, $6, $7, $8)
            RETURNING id, bildiren_kullanici_id, fotograf_url, enlem, boylam, allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi;
        `;
        const sonuc = await pool.query(sorgu, [
            kullaniciId,
            fotograf_url,
            kayitBoylam,
            kayitEnlem,
            aracTurleri,
            guvenSkoru,
            aiOnayli,
            bildirilenDurum
        ]);

        const yeniPark = sonuc.rows[0];
        await otomatikPuanVeRozetEkle(kullaniciId, 15, 'Yeni park bildirimi', `PARK_EKLE_${yeniPark.id}`);
        if (aiOnayli) {
            await otomatikPuanVeRozetEkle(kullaniciId, 10, 'AI doğrulamalı park bildirimi bonusu', `PARK_AI_${yeniPark.id}`);
        }
        await kullaniciItibariGuncelle(kullaniciId);

        return res.status(201).json({
            islem: 'yeni_kayit',
            kazanilan_xp: aiOnayli ? 25 : 15,
            mesaj: aiOnayli
                ? 'Park noktası AI tarafından doğrulandı, kaydedildi ve +25 XP kazandınız!'
                : 'Park noktası eklendi ve +15 XP kazandınız!',
            park_noktasi: yeniPark,
            konum: aiKonum,
            ai_yanit: aiYanit
        });
    } catch (err) {
        geciciDosyaSil(req.file?.path);
        hataKaydet('PARK_EKLE', err, { kullaniciId: req.kullanici?.id });
        return res.status(500).json({ hata: 'Park noktası kaydedilemedi.', detay: err.message });
    }
});

app.get('/api/park/gecmisim', tokenDogrula, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, bildiren_kullanici_id, fotograf_url, enlem, boylam, allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi
             FROM park_noktalari WHERE bildiren_kullanici_id = $1 ORDER BY olusturulma_tarihi DESC LIMIT 50`,
            [req.kullanici.id]
        );
        res.json(rows);
    } catch (err) {
        hataKaydet('PARK_GECMISIM', err, { kullaniciId: req.kullanici.id });
        res.status(500).json({ hata: err.message });
    }
});

app.get('/api/park/:id', async (req, res) => {
    try {
        if (!/^\d+$/.test(req.params.id)) {
            return res.status(400).json({ hata: 'Geçersiz park ID.' });
        }
        const { rows } = await pool.query(
            `SELECT id, bildiren_kullanici_id, fotograf_url, enlem, boylam, allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi
             FROM park_noktalari WHERE id = $1`,
            [req.params.id]
        );
        if (rows.length === 0) return res.status(404).json({ hata: 'Park noktası bulunamadı.' });
        res.json(rows[0]);
    } catch (err) {
        hataKaydet('PARK_DETAY', err);
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/park/oyla', tokenDogrula, async (req, res) => {
    try {
        const { park_id, oy_tipi } = req.body;
        const kullaniciId = req.kullanici.id;

        if (!park_id || !['artik_dolu', 'hala_bos'].includes(oy_tipi)) {
            return res.status(400).json({ hata: 'Geçerli park_id ve oy_tipi (hala_bos / artik_dolu) gönderin.' });
        }

        const parkKontrol = await pool.query(
            `SELECT p.id, p.bildiren_kullanici_id, p.guncel_guven_skoru, p.olusturulma_tarihi,
                    COALESCE(k.guvenilirlik_puani, 50) AS bildiren_itibar
             FROM park_noktalari p
             JOIN kullanicilar k ON k.id = p.bildiren_kullanici_id
             WHERE p.id = $1`,
            [park_id]
        );
        if (parkKontrol.rows.length === 0) return res.status(404).json({ hata: 'Park noktası bulunamadı.' });

        const park = parkKontrol.rows[0];
        if (park.bildiren_kullanici_id === kullaniciId) {
            return res.status(403).json({ hata: 'Kendi park bildiriminize oy veremezsiniz.' });
        }

        const oncekiOy = await pool.query(
            'SELECT id FROM dogrulama_oylari WHERE park_id = $1 AND oy_veren_kullanici_id = $2',
            [park_id, kullaniciId]
        );
        if (oncekiOy.rows.length > 0) {
            return res.status(409).json({ hata: 'Bu park noktasına zaten oy verdiniz.' });
        }

        await pool.query(
            'INSERT INTO dogrulama_oylari (park_id, oy_veren_kullanici_id, oy_tipi) VALUES ($1, $2, $3)',
            [park_id, kullaniciId, oy_tipi]
        );

        const oySayilari = await pool.query(
            `SELECT 
                COUNT(*) FILTER (WHERE oy_tipi = 'hala_bos')::INT AS bos_oy,
                COUNT(*) FILTER (WHERE oy_tipi = 'artik_dolu')::INT AS dolu_oy
             FROM dogrulama_oylari WHERE park_id = $1`,
            [park_id]
        );

        const bosOy = oySayilari.rows[0].bos_oy;
        const doluOy = oySayilari.rows[0].dolu_oy;
        const gecenDakika = Math.max(0, Math.round((Date.now() - new Date(park.olusturulma_tarihi).getTime()) / 60000));

        let guncelGuvenSkoru = Math.min(100, Math.max(0, (park.guncel_guven_skoru || 50) + (oy_tipi === 'hala_bos' ? 5 : -20)));

        try {
            const aiGuvenYanit = await aiJsonGonder('/calculate-spot-confidence', {
                initial_ai_confidence: Math.max(0, Math.min(1, (park.guncel_guven_skoru || 70) / 100)),
                elapsed_minutes: gecenDakika,
                still_empty_votes: bosOy,
                now_occupied_votes: doluOy,
                reporter_trust_score: Math.max(0, Math.min(1, park.bildiren_itibar / 100))
            });

            const hamSkor = aiGuvenYanit?.confidence ?? aiGuvenYanit?.spot_confidence ?? aiGuvenYanit?.score;
            if (typeof hamSkor === 'number') {
                guncelGuvenSkoru = hamSkor <= 1 ? Math.round(hamSkor * 100) : Math.round(hamSkor);
                guncelGuvenSkoru = Math.max(0, Math.min(100, guncelGuvenSkoru));
            }
        } catch (aiErr) {
            hataKaydet('AI_SPOT_CONFIDENCE_FALLBACK', aiErr, { parkId: park_id });
        }

        if (oy_tipi === 'artik_dolu') {
            await pool.query(
                "UPDATE park_noktalari SET durum = 'dolu', guncel_guven_skoru = $1, guncellenme_tarihi = CURRENT_TIMESTAMP WHERE id = $2",
                [guncelGuvenSkoru, park_id]
            );
        } else {
            await pool.query(
                'UPDATE park_noktalari SET guncel_guven_skoru = $1, guncellenme_tarihi = CURRENT_TIMESTAMP WHERE id = $2',
                [guncelGuvenSkoru, park_id]
            );
            await kullaniciItibariGuncelle(park.bildiren_kullanici_id);
        }

        await otomatikPuanVeRozetEkle(kullaniciId, 5, 'Park durumu oylaması', `PARK_OY_${park_id}_${kullaniciId}`);
        res.json({
            mesaj: 'Oyunuz kaydedildi ve +5 XP kazandınız!',
            guncel_guven_skoru: guncelGuvenSkoru
        });
    } catch (err) {
        hataKaydet('PARK_OYLA', err, { kullaniciId: req.kullanici.id });
        res.status(400).json({ hata: 'Oy kaydedilemedi.', detay: err.message });
    }
});

// ================= LİDERLİK VE İSTATİSTİK =================

app.get('/api/liderlik-tablosu', async (req, res) => {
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

app.get('/api/liderlik-tablosu/aylik', async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT k.id, k.ad_soyad, k.profil_fotografi_url, k.rozet, SUM(p.kazanilan_puan)::INT AS aylik_puan
            FROM puan_gecmisi p
            JOIN kullanicilar k ON k.id = p.kullanici_id
            WHERE p.olusturma_tarihi >= date_trunc('month', CURRENT_DATE)
            GROUP BY k.id
            ORDER BY aylik_puan DESC
            LIMIT 10;
        `);
        res.json(rows);
    } catch (err) {
        hataKaydet('LIDERLIK_AYLIK', err);
        res.status(500).json({ hata: 'Aylık liderlik tablosu alınamadı.' });
    }
});

app.get('/api/hesap/istatistik', tokenDogrula, async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT id, ad_soyad, toplam_puan, rozet, guvenilirlik_puani,
                   (SELECT COUNT(*) + 1 FROM kullanicilar k2 WHERE COALESCE(k2.toplam_puan, 0) > COALESCE(k1.toplam_puan, 0)) AS siralama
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

app.get('/api/otoparklar/ispark', async (req, res) => {
    try {
        const response = await axios.get('https://api.ibb.gov.tr/ispark/Park', { timeout: 10000 });
        const otoparklar = response.data.slice(0, 30).map(park => ({
            ispark_id: park.parkID,
            otopark_adi: park.parkName,
            enlem: parseFloat(park.lat),
            boylam: parseFloat(park.lng),
            kapasite: park.capacity,
            bos_kapasite: park.emptyCapacity,
            ilce: park.district
        }));
        res.json(otoparklar);
    } catch (err) {
        hataKaydet('ISPARK_LISTE', err);
        res.status(500).json({ hata: 'İSPARK verileri alınamadı.', detay: err.message });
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

app.post('/api/favoriler', tokenDogrula, async (req, res) => {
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

app.get('/api/otoparklar/yakin', async (req, res) => {
    try {
        const { lat, lng, mesafe = 5000 } = req.query;
        const enlem = koordinatSayiyaCevir(lat);
        const boylam = koordinatSayiyaCevir(lng);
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
            WHERE ST_DWithin(konum::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
            ORDER BY mesafe_metre ASC
            LIMIT 20;
        `, [boylam, enlem, parseInt(mesafe, 10) || 5000]);

        res.json(rows);
    } catch (err) {
        hataKaydet('OTOPARK_YAKIN', err);
        res.status(500).json({ hata: 'Yakındaki otoparklar alınamadı.', detay: err.message });
    }
});

app.get('/api/otoparklar/:id/durum', async (req, res) => {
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
        hataKaydet('OTOPARK_DURUM', err);
        res.status(500).json({ hata: 'Otopark durumu alınamadı.', detay: err.message });
    }
});

// ================= ÇOKLU ROZET SİSTEMİ =================

app.get('/api/hesap/rozetlerim', tokenDogrula, async (req, res) => {
    try {
        const kullaniciId = req.kullanici.id;
        const puanSonuc = await pool.query('SELECT COALESCE(toplam_puan, 0) AS toplam_puan FROM kullanicilar WHERE id = $1', [kullaniciId]);
        const toplam = puanSonuc.rows[0]?.toplam_puan || 0;

        const hakEdilenler = ['Yeni Sürücü'];
        if (toplam >= 50) hakEdilenler.push('Aktif Kaşif');
        if (toplam >= 200) hakEdilenler.push('Mahalle Rehberi');
        if (toplam >= 500) hakEdilenler.push('Park Ustası');

        for (const rozetAdi of hakEdilenler) {
            const varMi = await pool.query(
                'SELECT id FROM kullanici_rozetleri WHERE kullanici_id = $1 AND rozet_adi = $2',
                [kullaniciId, rozetAdi]
            );
            if (varMi.rows.length === 0) {
                await pool.query(
                    'INSERT INTO kullanici_rozetleri (kullanici_id, rozet_adi) VALUES ($1, $2)',
                    [kullaniciId, rozetAdi]
                );
            }
        }

        const { rows } = await pool.query(
            'SELECT id, rozet_adi, kazanilma_tarihi FROM kullanici_rozetleri WHERE kullanici_id = $1 ORDER BY kazanilma_tarihi ASC',
            [kullaniciId]
        );
        res.json({ toplam_puan: toplam, rozetler: rows });
    } catch (err) {
        hataKaydet('HESAP_ROZETLERIM', err, { kullaniciId: req.kullanici.id });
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
        const [kullanicilar, araclar, parkNoktalari] = await Promise.all([
            pool.query('SELECT id, ad_soyad, email, telefon, telefon_dogrulandi, toplam_puan, guvenilirlik_puani, rozet, eposta_dogrulandi, ehliyet_dogrulandi, kvkk_onay_tarihi, kvkk_surum FROM kullanicilar'),
            pool.query('SELECT * FROM araclar'),
            pool.query('SELECT id, bildiren_kullanici_id, fotograf_url, enlem, boylam, allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi FROM park_noktalari')
        ]);

        res.json({
            yedek_tarihi: new Date().toISOString(),
            tablolar: {
                kullanicilar: kullanicilar.rows,
                araclar: araclar.rows,
                park_noktalari: parkNoktalari.rows
            }
        });
    } catch (err) {
        hataKaydet('SISTEM_YEDEK', err);
        res.status(500).json({ hata: 'Yedek alınamadı.', detay: err.message });
    }
});

cron.schedule('*/15 * * * *', async () => {
    try {
        const sonuc = await pool.query(
            `UPDATE park_noktalari 
             SET durum = 'suresi_doldu', guncellenme_tarihi = CURRENT_TIMESTAMP
             WHERE durum = 'bos' AND COALESCE(guncellenme_tarihi, olusturulma_tarihi) < NOW() - ($1::INT * INTERVAL '1 minute')`,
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