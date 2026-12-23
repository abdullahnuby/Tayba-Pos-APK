# ربط Google Drive لكل محل

كل محل يربط درايفه الخاص من داخل موقع KAYAN: **جاهزية البيع والإعداد ← الأوفلاين والنسخ ← درايف محلك**.
صاحب المحل يدوس «ربط Google Drive» ويختار حسابه عند جوجل مرة واحدة، وبعدها:
- نسخة يومية أوتوماتيك (كرون 01:00 UTC، حوالي 03:00 القاهرة) لبيانات **محله بس** — مش قاعدة المنصة كلها — بتترفع لفولدر `KAYAN` في درايفه، أو لفولدر معين يختاره بنفسه بزرار «اختيار/تغيير الفولدر» (Google Picker).
- الشاشة تعرض الحساب والفولدر المرتبطين وحالة ووقت آخر نسخة واسم ملفها، مع زرار «نسخة الآن» و«فصل الربط».
- الصلاحية المطلوبة `drive.file` بس: البرنامج يشوف الملفات والفولدرات اللي هو عملها أو اللي صاحب المحل اختارها بنفسه، مش كل درايفه.
- توكن الربط (refresh token) متشفر AES-256-GCM بمفتاح في متغيرات بيئة السيرفر، ومعزول لكل محل؛ كلمات المرور وPIN ما بتطلعش في النسخة أصلًا.
- نسخة المنصة الكاملة اليومية على درايف عبدالله منفصلة وزي ما هي، ما اتلمستش.

## الخطوة الناقصة للتفعيل (إعداد مرة واحدة من عبدالله/إدارة المنصة)
الربط **مش شغال لحد ما الإعداد ده يخلص**، والشاشة بتقول كده بصراحة:
1. في Google Cloud Console: مشروع جديد أو موجود، فعّل **Google Drive API** و**Google Picker API**.
2. OAuth consent screen: External، اسم التطبيق KAYAN، والـscope `drive.file` + `openid` + `email`. (لحد ما التطبيق يتوثق من جوجل، ضيف حسابات المحلات التجريبية كـTest users، أو انشر الشاشة.)
3. Credentials ← OAuth client ID نوع Web application، وAuthorized redirect URI:
   `https://kayan-pos.vercel.app/api/drive/callback`
4. Credentials ← API key للـPicker (قيّدها على دومين kayan-pos.vercel.app وPicker API).
5. في Vercel Environment Variables للمشروع:
   - `GOOGLE_OAUTH_CLIENT_ID`
   - `GOOGLE_OAUTH_CLIENT_SECRET`
   - `GOOGLE_OAUTH_REDIRECT_URI=https://kayan-pos.vercel.app/api/drive/callback`
   - `DRIVE_TOKEN_ENCRYPTION_KEY` (32 بايت base64، يتولد مرة ويتحفظ؛ تغييره بعد الربط يبوّظ التوكنات المتشفرة)
   - `GOOGLE_PICKER_API_KEY`
   - `GOOGLE_CLOUD_PROJECT_NUMBER` (رقم المشروع، للـPicker)
   - `CRON_SECRET` (سر عشوائي، Vercel بيبعته للكرون اليومي)
6. تطبيق هجرة `db/migrations/0008_drive_backup.sql` مع النشر، وبعدين كل صاحب محل يربط من إعداداته بنفسه.
