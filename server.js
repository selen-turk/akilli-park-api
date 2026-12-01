const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const axios = require('axios');
require('dotenv').config();
const cron = require('node-cron');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const fs = require('fs');
const nodemailer = require('nodemailer');
const rateLimit = require('express-rate-limit');

const app = express();
app.use(cors());
app.use(express.json());

if (!fs.existsSync('uploads')) {
    fs.mkdirSync('uploads');
}

const genelLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 150,
    message: { hata: 'Çok fazla istek gönderdiniz, lütfen biraz bekleyin.' }
});
app.use('/api/', genelLimit);

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

pool.on('error', (err) => {
    console.error('Beklenmeyen veritabanı hatası:', err.message);
});

pool.query('SELECT PostGIS_Version();', (err, res) => {
    if (err) {
        console.error('Veritabanı bağlantı hatası:', err.message);
    } else {
        console.log('Bulut Veritabanına (Neon) Başarıyla Bağlanıldı!');
        console.log('Aktif PostGIS Sürümü:', res.rows[0].postgis_version);
    }
});

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});

const upload = multer({
    dest: 'uploads/',
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Sadece resim dosyaları yüklenebilir!'), false);
        }
    }
});

const mailGonderici = process.env.EMAIL_USER && process.env.EMAIL_PASS
    ? nodemailer.createTransport({
        service: 'gmail',
        auth: {
            user: process.env.EMAIL_USER,
            pass: process.env.EMAIL_PASS
        }
    })
    : null;

async function epostaKoduGonder(aliciEmail, konu, kod) {
    if (!mailGonderici) {
        console.log(`[TEST MODU] ${aliciEmail} adresine gönderilecek kod (${konu}): ${kod}`);
        return;
    }
    await mailGonderici.sendMail({
        from: `"PARKLA" <${process.env.EMAIL_USER}>`,
        to: aliciEmail,
        subject: konu,
        text: `PARKLA doğrulama kodunuz: ${kod}\nBu kod 15 dakika boyunca geçerlidir.`
    });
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

async function otomatikPuanVeRozetEkle(kullaniciId, puan, aciklama) {
    await pool.query(
        'INSERT INTO puan_gecmisi (kullanici_id, kazanilan_puan, aciklama) VALUES ($1, $2, $3)',
        [kullaniciId, puan, aciklama]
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
}

app.get('/', (req, res) => {
    res.json({
        durum: 'Aktif',
        mesaj: 'PARKLA Akıllı Park Destek Sistemi API Çalışıyor!'
    });
});

// ================= AUTH & DOĞRULAMA =================

app.post('/api/auth/kayit', async (req, res) => {
    try {
        const { ad_soyad, email, sifre, telefon, kvkk_surum } = req.body;
        if (!ad_soyad || !email || !sifre) {
            return res.status(400).json({ hata: 'Ad soyad, e-posta ve şifre zorunludur.' });
        }

        const sifre_hash = await bcrypt.hash(sifre, 10);
        const kod = Math.floor(100000 + Math.random() * 900000).toString();
        const sonGecerlilik = new Date(Date.now() + 15 * 60 * 1000);

        const sonuc = await pool.query(
            `INSERT INTO kullanicilar 
             (ad_soyad, email, sifre_hash, telefon, kvkk_onay_tarihi, kvkk_surum, dogrulama_kodu, dogrulama_kodu_son_gecerlilik) 
             VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, $5, $6, $7) 
             RETURNING id, ad_soyad, email, telefon, toplam_puan, guvenilirlik_puani, rozet, eposta_dogrulandi`,
            [ad_soyad, email, sifre_hash, telefon || null, kvkk_surum || 'v1.0', kod, sonGecerlilik]
        );

        await epostaKoduGonder(email, 'PARKLA E-posta Doğrulama Kodu', kod);
        res.status(201).json({ mesaj: 'Kayıt başarılı! Doğrulama kodu e-postanıza gönderildi.', kullanici: sonuc.rows[0] });
    } catch (err) {
        res.status(400).json({ hata: 'Kayıt başarısız (E-posta kullanımda olabilir).', detay: err.message });
    }
});

app.post('/api/auth/eposta-dogrula', async (req, res) => {
    try {
        const { email, kod } = req.body;
        const sonuc = await pool.query(
            'SELECT id, dogrulama_kodu, dogrulama_kodu_son_gecerlilik FROM kullanicilar WHERE email = $1',
            [email]
        );

        if (sonuc.rows.length === 0) return res.status(404).json({ hata: 'Kullanıcı bulunamadı.' });
        const k = sonuc.rows[0];

        if (k.dogrulama_kodu !== kod || new Date() > new Date(k.dogrulama_kodu_son_gecerlilik)) {
            return res.status(400).json({ hata: 'Kod hatalı veya süresi dolmuş.' });
        }

        await pool.query(
            'UPDATE kullanicilar SET eposta_dogrulandi = TRUE, dogrulama_kodu = NULL WHERE id = $1',
            [k.id]
        );
        res.json({ mesaj: 'E-posta başarıyla doğrulandı!' });
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/auth/giris', async (req, res) => {
    try {
        const { email, sifre } = req.body;
        const sonuc = await pool.query('SELECT * FROM kullanicilar WHERE email = $1', [email]);

        if (sonuc.rows.length === 0) return res.status(404).json({ hata: 'Kullanıcı bulunamadı.' });

        const kullanici = sonuc.rows[0];
        const sifreDogruMu = await bcrypt.compare(sifre, kullanici.sifre_hash);
        if (!sifreDogruMu) return res.status(401).json({ hata: 'Hatalı şifre!' });

        const token = jwt.sign({ id: kullanici.id, email: kullanici.email }, process.env.JWT_SECRET, { expiresIn: '7d' });

        res.json({
            mesaj: 'Giriş başarılı!',
            token,
            kullanici: {
                id: kullanici.id,
                ad_soyad: kullanici.ad_soyad,
                email: kullanici.email,
                telefon: kullanici.telefon,
                profil_fotografi_url: kullanici.profil_fotografi_url,
                toplam_puan: kullanici.toplam_puan,
                guvenilirlik_puani: kullanici.guvenilirlik_puani,
                rozet: kullanici.rozet,
                eposta_dogrulandi: kullanici.eposta_dogrulandi,
                ehliyet_dogrulandi: kullanici.ehliyet_dogrulandi
            }
        });
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/auth/sifremi-unuttum', async (req, res) => {
    try {
        const { email } = req.body;
        const kod = Math.floor(100000 + Math.random() * 900000).toString();
        const sonGecerlilik = new Date(Date.now() + 15 * 60 * 1000);

        const sonuc = await pool.query(
            'UPDATE kullanicilar SET dogrulama_kodu = $1, dogrulama_kodu_son_gecerlilik = $2 WHERE email = $3 RETURNING id',
            [kod, sonGecerlilik, email]
        );

        if (sonuc.rows.length === 0) return res.status(404).json({ hata: 'Bu e-posta ile kayıtlı kullanıcı yok.' });

        await epostaKoduGonder(email, 'PARKLA Şifre Sıfırlama Kodu', kod);
        res.json({ mesaj: 'Şifre sıfırlama kodu e-postanıza gönderildi.' });
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/auth/sifre-sifirla', async (req, res) => {
    try {
        const { email, kod, yeni_sifre } = req.body;
        const sonuc = await pool.query(
            'SELECT id, dogrulama_kodu, dogrulama_kodu_son_gecerlilik FROM kullanicilar WHERE email = $1',
            [email]
        );

        if (sonuc.rows.length === 0) return res.status(404).json({ hata: 'Kullanıcı bulunamadı.' });
        const k = sonuc.rows[0];

        if (k.dogrulama_kodu !== kod || new Date() > new Date(k.dogrulama_kodu_son_gecerlilik)) {
            return res.status(400).json({ hata: 'Kod hatalı veya süresi dolmuş.' });
        }

        const yeniHash = await bcrypt.hash(yeni_sifre, 10);
        await pool.query(
            'UPDATE kullanicilar SET sifre_hash = $1, dogrulama_kodu = NULL WHERE id = $2',
            [yeniHash, k.id]
        );
        res.json({ mesaj: 'Şifreniz başarıyla güncellendi!' });
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

// ================= HESAP VE PROFİL YÖNETİMİ =================

app.put('/api/hesap/profil', tokenDogrula, async (req, res) => {
    try {
        const { ad_soyad, telefon, profil_fotografi_url, ehliyet_dogrulandi } = req.body;
        const sonuc = await pool.query(
            `UPDATE kullanicilar 
             SET ad_soyad = COALESCE($1, ad_soyad),
                 telefon = COALESCE($2, telefon),
                 profil_fotografi_url = COALESCE($3, profil_fotografi_url),
                 ehliyet_dogrulandi = COALESCE($4, ehliyet_dogrulandi)
             WHERE id = $5
             RETURNING id, ad_soyad, email, telefon, profil_fotografi_url, ehliyet_dogrulandi`,
            [ad_soyad, telefon, profil_fotografi_url, ehliyet_dogrulandi, req.kullanici.id]
        );
        res.json({ mesaj: 'Profil güncellendi.', kullanici: sonuc.rows[0] });
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

app.put('/api/hesap/sifre-degistir', tokenDogrula, async (req, res) => {
    try {
        const { eski_sifre, yeni_sifre } = req.body;
        const sonuc = await pool.query('SELECT sifre_hash FROM kullanicilar WHERE id = $1', [req.kullanici.id]);
        const dogruMu = await bcrypt.compare(eski_sifre, sonuc.rows[0].sifre_hash);

        if (!dogruMu) return res.status(401).json({ hata: 'Mevcut şifreniz hatalı.' });

        const yeniHash = await bcrypt.hash(yeni_sifre, 10);
        await pool.query('UPDATE kullanicilar SET sifre_hash = $1 WHERE id = $2', [yeniHash, req.kullanici.id]);
        res.json({ mesaj: 'Şifreniz değiştirildi.' });
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

app.delete('/api/hesap/sil', tokenDogrula, async (req, res) => {
    try {
        await pool.query('DELETE FROM kullanicilar WHERE id = $1', [req.kullanici.id]);
        res.json({ mesaj: 'Hesabınız ve ilişkili verileriniz kalıcı olarak silindi.' });
    } catch (err) {
        res.status(500).json({ hata: err.message });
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
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/araclar', tokenDogrula, async (req, res) => {
    try {
        const { plaka, marka_model, renk, varsayilan_mi } = req.body;
        if (!plaka) return res.status(400).json({ hata: 'Plaka zorunludur.' });

        if (varsayilan_mi) {
            await pool.query('UPDATE araclar SET varsayilan_mi = FALSE WHERE kullanici_id = $1', [req.kullanici.id]);
        }

        const { rows } = await pool.query(
            `INSERT INTO araclar (kullanici_id, plaka, marka_model, renk, varsayilan_mi)
             VALUES ($1, $2, $3, $4, $5) RETURNING *`,
            [req.kullanici.id, plaka.toUpperCase(), marka_model || null, renk || null, !!varsayilan_mi]
        );
        res.status(201).json({ mesaj: 'Araç eklendi.', arac: rows[0] });
    } catch (err) {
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
            [plaka ? plaka.toUpperCase() : null, marka_model, renk, varsayilan_mi, req.params.id, req.kullanici.id]
        );

        if (rows.length === 0) return res.status(404).json({ hata: 'Araç bulunamadı.' });
        res.json({ mesaj: 'Araç güncellendi.', arac: rows[0] });
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

app.delete('/api/araclar/:id', tokenDogrula, async (req, res) => {
    try {
        const { rowCount } = await pool.query(
            'DELETE FROM araclar WHERE id = $1 AND kullanici_id = $2',
            [req.params.id, req.kullanici.id]
        );
        if (rowCount === 0) return res.status(404).json({ hata: 'Araç bulunamadı.' });
        res.json({ mesaj: 'Araç silindi.' });
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

// ================= PARK VE TOPLULUK SİSTEMİ =================

app.get('/api/park/yakindakiler', async (req, res) => {
    try {
        const { lat, lng, mesafe = 5000 } = req.query;
        if (!lat || !lng) return res.status(400).json({ hata: 'Lütfen lat ve lng gönderin.' });

        const sorgu = `
            SELECT id, bildiren_kullanici_id, fotograf_url, enlem, boylam, 
                   allowed_vehicles, guncel_guven_skoru, durum, ai_onayli_mi, olusturulma_tarihi,
                   ROUND(ST_Distance(konum, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography)) AS mesafe_metre
            FROM park_noktalari
            WHERE durum = 'bos'
              AND olusturulma_tarihi > NOW() - INTERVAL '1 hour'
              AND ST_DWithin(konum, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
            ORDER BY mesafe_metre ASC;
        `;

        const sonuc = await pool.query(sorgu, [parseFloat(lng), parseFloat(lat), parseInt(mesafe)]);
        res.json(sonuc.rows);
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/park/ekle', tokenDogrula, async (req, res) => {
    try {
        const { enlem, boylam, fotograf_url, allowed_vehicles } = req.body;
        const kullaniciId = req.kullanici.id;

        const tekrarKontrol = await pool.query(
            `SELECT id FROM park_noktalari 
             WHERE durum = 'bos' 
               AND olusturulma_tarihi > NOW() - INTERVAL '10 minutes'
               AND ST_DWithin(konum, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, 30)`,
            [parseFloat(boylam), parseFloat(enlem)]
        );

        if (tekrarKontrol.rows.length > 0) {
            return res.status(409).json({ hata: 'Bu konumda son 10 dakika içinde zaten bildirim yapılmış.' });
        }

        const sorgu = `
            INSERT INTO park_noktalari (bildiren_kullanici_id, fotograf_url, konum, enlem, boylam, allowed_vehicles, ai_onayli_mi, durum)
            VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $4, $3, $5, FALSE, 'bos')
            RETURNING *;
        `;
        const sonuc = await pool.query(sorgu, [
            kullaniciId,
            fotograf_url || 'https://ornek.com/default_park.jpg',
            parseFloat(boylam),
            parseFloat(enlem),
            allowed_vehicles || ['car']
        ]);

        await otomatikPuanVeRozetEkle(kullaniciId, 15, 'Yeni boş park bildirimi');

        res.status(201).json({ mesaj: 'Park noktası eklendi ve +15 XP kazandınız!', park_noktasi: sonuc.rows[0] });
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

app.get('/api/park/gecmisim', tokenDogrula, async (req, res) => {
    try {
        const { rows } = await pool.query(
            'SELECT * FROM park_noktalari WHERE bildiren_kullanici_id = $1 ORDER BY olusturulma_tarihi DESC LIMIT 50',
            [req.kullanici.id]
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/park/oyla', tokenDogrula, async (req, res) => {
    try {
        const { park_id, oy_tipi } = req.body;
        const kullaniciId = req.kullanici.id;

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

        if (oy_tipi === 'artik_dolu') {
            await pool.query("UPDATE park_noktalari SET durum = 'dolu', guncellenme_tarihi = CURRENT_TIMESTAMP WHERE id = $1", [park_id]);
        } else if (oy_tipi === 'hala_bos') {
            await pool.query('UPDATE park_noktalari SET guncel_guven_skoru = LEAST(100, guncel_guven_skoru + 5), guncellenme_tarihi = CURRENT_TIMESTAMP WHERE id = $1', [park_id]);
        }

        await otomatikPuanVeRozetEkle(kullaniciId, 5, 'Park durumu oylaması');
        res.json({ mesaj: 'Oyunuz kaydedildi ve +5 XP kazandınız!' });
    } catch (err) {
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
        res.status(500).json({ hata: err.message });
    }
});

// ================= FOTOĞRAF VE İSPARK =================

app.post('/api/fotograf-yukle', tokenDogrula, upload.single('fotograf'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ hata: 'Lütfen bir fotoğraf seçin.' });

        const sonuc = await cloudinary.uploader.upload(req.file.path, {
            folder: 'akilli_park_fotograflar'
        });

        fs.unlinkSync(req.file.path);
        res.json({ mesaj: 'Fotoğraf başarıyla buluta yüklendi!', fotograf_url: sonuc.secure_url });
    } catch (hata) {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        res.status(500).json({ hata: 'Yükleme başarısız oldu.', detay: hata.message });
    }
});

app.get('/api/otoparklar/ispark', async (req, res) => {
    try {
        const response = await axios.get('https://api.ibb.gov.tr/ispark/Park');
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
        res.status(500).json({ hata: 'İSPARK verileri alınamadı.', detay: err.message });
    }
});

cron.schedule('0 * * * *', async () => {
    console.log('İSPARK verileri güncelleniyor...');
    try {
        const response = await axios.get('https://api.ibb.gov.tr/ispark/Park');
        for (const park of response.data) {
            await pool.query(
                `INSERT INTO otoparklar (ispark_id, otopark_adi, ilce, kapasite, bos_kapasite, konum)
                 VALUES ($1, $2, $3, $4, $5, ST_SetSRID(ST_MakePoint($6, $7), 4326))
                 ON CONFLICT (ispark_id) 
                 DO UPDATE SET bos_kapasite = EXCLUDED.bos_kapasite;`,
                [park.parkID, park.parkName, park.district, park.capacity, park.emptyCapacity, park.lng, park.lat]
            );
        }
        console.log('İSPARK verileri güncellendi!');
    } catch (error) {
        console.error('İSPARK güncelleme hatası:', error.message);
    }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(`Sunucu http://localhost:${PORT} adresinde çalışıyor...`);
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
        res.status(500).json({ hata: err.message });
    }
});

app.post('/api/favoriler', tokenDogrula, async (req, res) => {
    try {
        const { otopark_id } = req.body;
        if (!otopark_id) return res.status(400).json({ hata: 'otopark_id zorunludur.' });

        const { rows } = await pool.query(
            `INSERT INTO favori_otoparklar (kullanici_id, otopark_id)
             VALUES ($1, $2)
             ON CONFLICT (kullanici_id, otopark_id) DO NOTHING
             RETURNING *;`,
            [req.kullanici.id, otopark_id]
        );
        res.status(201).json({ mesaj: 'Otopark favorilere eklendi.', favori: rows[0] || null });
    } catch (err) {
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
        res.status(500).json({ hata: err.message });
    }
});

// ================= KONUMA GÖRE EN YAKIN İSPARK =================

app.get('/api/otoparklar/yakin', async (req, res) => {
    try {
        const { lat, lng, mesafe = 5000 } = req.query;
        if (!lat || !lng) return res.status(400).json({ hata: 'Lütfen lat ve lng gönderin.' });

        const { rows } = await pool.query(`
            SELECT id, ispark_id, otopark_adi, ilce, kapasite, bos_kapasite,
                   ST_Y(konum::geometry) AS enlem,
                   ST_X(konum::geometry) AS boylam,
                   ROUND(ST_Distance(konum::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography)) AS mesafe_metre
            FROM otoparklar
            WHERE ST_DWithin(konum::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
            ORDER BY mesafe_metre ASC
            LIMIT 20;
        `, [parseFloat(lng), parseFloat(lat), parseInt(mesafe)]);

        res.json(rows);
    } catch (err) {
        res.status(500).json({ hata: 'Yakındaki otoparklar alınamadı.', detay: err.message });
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
        res.status(500).json({ hata: err.message });
    }
});