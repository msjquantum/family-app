# Our Family Archive (Collaborative Family Tree PWA)

A mobile-first **Progressive Web App (PWA)** for preserving and exploring extended family history (~100+ years). It serves as both a **public read-only website** and an **installable Android app**—with zero-account token access and an admin approval workflow.

---

## Deploying Publicly for \$0/month (GitHub Pages + Supabase)

Your site will live at **`https://msjquantum.github.io/family-app/`** (and you can attach a custom domain anytime later).

### Step 1: Set up the free Supabase backend (2 minutes)
1. Create a free project at **https://supabase.com**.
2. Open **SQL Editor → New Query**, paste the entire contents of `supabase/schema.sql`, and click **Run**.
   * *Tip:* Before running (or right after in the Admin panel), change the default admin code `ADMIN-FAMILY-2026` to your own secret code.
3. Go to **Project Settings → API** and copy:
   * **Project URL** (e.g. `https://xxxx.supabase.co`)
   * **Publishable / `anon` public key**
4. Paste both into `public/js/config.js`:
   ```js
   window.FAMILY_CONFIG = {
     supabaseUrl: "https://xxxx.supabase.co",
     supabaseAnonKey: "eyJ...",
   };
   ```

### Step 2: Push to GitHub (`msjquantum/family-app`)
1. Create a new public repository named **`family-app`** at **https://github.com/new** (leave it empty—no README/gitignore).
2. From inside `family-app/`, push your code:
   ```bash
   git add public/js/config.js
   git commit -m "Configure Supabase backend"
   git remote add origin https://github.com/msjquantum/family-app.git
   git push -u origin main
   ```
3. In your GitHub repo, go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**.
4. Within ~30 seconds, your live PWA will be online at:
   **`https://msjquantum.github.io/family-app/`**

### Step 3: Add a Custom Domain Later (Optional)
Whenever you buy a domain (e.g. `myfamilyarchive.org`):
1. In GitHub repo **Settings → Pages → Custom domain**, enter your domain and enable **Enforce HTTPS**.
2. Add the DNS records GitHub shows at your domain registrar.
3. All relative links, PWA icons, and WhatsApp invite links automatically adapt to your custom domain—no code changes needed.

---

## Local Testing (No Supabase Needed)

Leave `public/js/config.js` empty and run:

```bash
python3 server.py
```

Open **http://127.0.0.1:8080** (`ADMIN-FAMILY-2026` for Admin, `FAMILY-EDIT-2026` for Contributor).

## Android App Install
Open your public HTTPS URL in Chrome on Android and tap **Install App** (or Chrome menu → *Add to Home screen*).
