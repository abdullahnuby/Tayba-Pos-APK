# طيبة POS — Official Android Release

## الإصدار الأول
- Version Name: `1.0.0`
- Version Code: `1`
- Application ID: `com.tayba.pos`
- APK: `android/app/build/outputs/apk/release/app-release.apk`

## قبل أول Release
1. احتفظ بمفتاح التوقيع في مكان آمن. نفس المفتاح مطلوب لكل التحديثات المستقبلية.
2. أنشئ keystore مرة واحدة:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\create-release-keystore.ps1
   ```
3. أنشئ `android/keystore.properties` باستخدام `android.keystore.properties.example` واملأ القيم الحقيقية.
4. لا ترفع `android/keystore.properties` أو ملف `.jks` إلى GitHub أو ZIP عام.

## بناء النسخة الرسمية
من جذر المشروع:
```powershell
npm.cmd run build
npx.cmd cap sync android
npm.cmd run android:release
```

بعد النجاح:
```text
android\app\build\outputs\apk\release\app-release.apk
```

## التحديثات
لكل تحديث لاحق:
- غيّر `version` في `package.json` عند الحاجة.
- ارفع `versionCode` في Android إلى رقم أكبر من السابق.
- استخدم **نفس keystore ونفس keyAlias**.
- ابنِ Release من جديد.

هذا يسمح بتثبيت التحديث فوق النسخة الحالية بدون حذف بيانات SQLite المحلية، طالما ظل Application ID والتوقيع ثابتين.

## دومين الـAPI الثابت وسلامة ملف التحميل (2026-12-26)

- الـAPK يتصل دائمًا بـ `https://kayan-pos.vercel.app` (ثابت
  `PRODUCTION_API_BASE` في `src/lib/api-base.ts`): ده دومين الإنتاج
  الصحيح لعبدالله — نفس قاعدة بيانات الويب — ولا يُغيَّر، لأن تغييره
  يفصل الـAPK عن بيانات المحل الحية. الويب نفسه يبقى same-origin.
- زر التحميل `/download/kayan.apk` يحوّل لملف ثابت على Google Drive
  (في `vercel.json`). سلامة الملف موثقة بهاش SHA-256 في
  `public/apk-sha256.txt` ويُقدَّم على `/apk-sha256.txt`؛ أي استبدال
  لملف Drive من غير تحديث الهاش يظهر فورًا عند المقارنة
  (`sha256sum kayan-pos.apk`).
- مع كل بناء/رفع APK جديد: شغّل
  `node scripts/apk-sha256.mjs <path-to-apk>` قبل الرفع واعتمد
  `public/apk-sha256.txt` المحدّث مع الإصدار. خطوة CI
  «Record APK SHA-256» تسجل هاش البناء مع الـartifact أيضًا.
- صلاحيات أندرويد (P2-13): مشروع Capacitor المتولد بلا
  CAMERA/RECORD_AUDIO/INTERNET؛ سكربت
  `scripts/ensure-android-permissions.mjs` يضيفها للمانيفست بعد
  `cap sync` في CI وفي `scripts/prepare-android.mjs` محليًا.
