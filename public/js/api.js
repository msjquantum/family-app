/**
 * Tri-mode API client:
 * 1. Google Sheets + Google Drive (Apps Script Web App) when `googleScriptUrl` is set.
 * 2. Supabase REST/RPC/Storage when `supabaseUrl` + `supabaseAnonKey` are set.
 * 3. Local Python server (/api/*) when running locally.
 */
window.FamilyAPI = (() => {
  const TOKEN_STORAGE_KEY = "family_archive_token";

  function cfg() {
    return window.FAMILY_CONFIG || {};
  }

  function isGoogleMode() {
    const c = cfg();
    return Boolean(c.googleScriptUrl && c.googleScriptUrl.trim());
  }

  function isSupabaseMode() {
    if (isGoogleMode()) return false;
    const c = cfg();
    return Boolean(c.supabaseUrl && c.supabaseUrl.trim() && c.supabaseAnonKey && c.supabaseAnonKey.trim());
  }

  function gsUrl() {
    return cfg().googleScriptUrl.trim();
  }

  function sbBase() {
    return cfg().supabaseUrl.trim().replace(/\/+$/, "");
  }

  function sbHeaders(extra = {}) {
    const key = cfg().supabaseAnonKey.trim();
    const base = {
      apikey: key,
      "Content-Type": "application/json",
    };
    if (key.startsWith("eyJ")) {
      base.Authorization = `Bearer ${key}`;
    }
    return Object.assign(base, extra);
  }

  function getToken() {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || "";
  }

  function setToken(code) {
    if (code) {
      localStorage.setItem(TOKEN_STORAGE_KEY, code.trim());
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  }

  /**
   * Call Google Apps Script Web App using CORS-simple POST (`text/plain`)
   * so GitHub Pages never triggers an OPTIONS preflight.
   */
  async function gsPost(action, params = {}) {
    const payload = Object.assign({ action, token: getToken() }, params);
    const resp = await fetch(gsUrl(), {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || (data && data.error)) {
      throw new Error((data && data.error) || `Request failed (${resp.status})`);
    }
    return data;
  }

  async function localRequest(path, options = {}) {
    const headers = Object.assign(
      { "Content-Type": "application/json" },
      options.headers || {}
    );
    const tok = getToken();
    if (tok) {
      headers["X-Access-Token"] = tok;
    }
    const resp = await fetch(path, { ...options, headers });
    const isJson = (resp.headers.get("Content-Type") || "").includes("application/json");
    const data = isJson ? await resp.json() : await resp.text();
    if (!resp.ok) {
      throw new Error((data && data.error) || `Request failed (${resp.status})`);
    }
    return data;
  }

  async function sbRpc(fnName, params = {}) {
    const resp = await fetch(`${sbBase()}/rest/v1/rpc/${fnName}`, {
      method: "POST",
      headers: sbHeaders(),
      body: JSON.stringify(params),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.message || data.error_description || data.error || `Request failed (${resp.status})`);
    }
    return data;
  }

  async function sbSelect(table, query = "select=*") {
    const resp = await fetch(`${sbBase()}/rest/v1/${table}?${query}`, {
      headers: sbHeaders(),
    });
    const data = await resp.json().catch(() => []);
    if (!resp.ok) {
      throw new Error((data && data.message) || `Failed to load ${table}`);
    }
    return data;
  }

  function dataUrlToBlob(dataUrl) {
    const [meta, b64] = dataUrl.split(",");
    const mimeMatch = /data:([^;]+);base64/.exec(meta || "");
    const mime = mimeMatch ? mimeMatch[1] : "image/jpeg";
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return { blob: new Blob([arr], { type: mime }), mime };
  }

  /**
   * Resize and compress a photo in the browser before upload so it looks sharp
   * in full-screen view (up to 1600px) while strictly staying under 2 MB.
   */
  function compressImageFile(file, maxDim = 1600, maxBytes = 2 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read image file"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("Invalid image file"));
        img.onload = () => {
          let dim = maxDim;
          let quality = 0.85;
          let dataUrl = "";

          for (let attempt = 0; attempt < 6; attempt++) {
            let { width, height } = img;
            if (width > dim || height > dim) {
              if (width >= height) {
                height = Math.round((height * dim) / width);
                width = dim;
              } else {
                width = Math.round((width * dim) / height);
                height = dim;
              }
            }
            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(img, 0, 0, width, height);
            dataUrl = canvas.toDataURL("image/jpeg", quality);

            const b64Len = dataUrl.length - (dataUrl.indexOf(",") + 1);
            const approxBytes = Math.ceil((b64Len * 3) / 4);
            if (approxBytes <= maxBytes) {
              resolve(dataUrl);
              return;
            }
            quality = Math.max(0.5, quality - 0.12);
            dim = Math.round(dim * 0.8);
          }
          resolve(dataUrl);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  return {
    isGoogleMode,
    isSupabaseMode,
    getToken,
    setToken,
    compressImageFile,

    async getTree() {
      if (isGoogleMode()) {
        const tok = getToken();
        const url = `${gsUrl()}?action=get_tree${tok ? `&token=${encodeURIComponent(tok)}` : ""}`;
        const resp = await fetch(url);
        const data = await resp.json();
        if (!resp.ok || data.error) throw new Error(data.error || "Failed to load tree");
        return data;
      }
      if (!isSupabaseMode()) return localRequest("/api/tree");
      const [settingsRows, people, relationships] = await Promise.all([
        sbSelect("settings", "select=key,value"),
        sbSelect("people", "select=*&order=id.asc"),
        sbSelect("relationships", "select=*&order=id.asc"),
      ]);
      const settings = {};
      for (const r of settingsRows) settings[r.key] = r.value;
      return { settings, people, relationships };
    },

    async getSession() {
      if (isGoogleMode()) {
        if (!getToken()) return { authenticated: false, role: "viewer", label: "Guest" };
        return gsPost("get_session");
      }
      if (!isSupabaseMode()) return localRequest("/api/session");
      const tok = getToken();
      if (!tok) return { authenticated: false, role: "viewer", label: "Guest" };
      return sbRpc("verify_token", { p_token: tok, p_touch: false });
    },

    async verifyToken(token) {
      if (isGoogleMode()) {
        return gsPost("verify_token", { token });
      }
      if (!isSupabaseMode()) {
        return localRequest("/api/auth/verify", {
          method: "POST",
          body: JSON.stringify({ token }),
        });
      }
      const res = await sbRpc("verify_token", { p_token: token, p_touch: true });
      if (!res || !res.authenticated) {
        throw new Error("Invalid or revoked access token");
      }
      return res;
    },

    async uploadPhoto(imageDataUrl) {
      if (isGoogleMode()) {
        return gsPost("upload_photo", { image_data: imageDataUrl });
      }
      if (!isSupabaseMode()) {
        return localRequest("/api/upload", {
          method: "POST",
          body: JSON.stringify({ image_data: imageDataUrl }),
        });
      }
      const { blob, mime } = dataUrlToBlob(imageDataUrl);
      const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
      const fileName = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
      const uploadUrl = `${sbBase()}/storage/v1/object/family-photos/${fileName}`;
      const key = cfg().supabaseAnonKey.trim();
      const uploadHeaders = {
        apikey: key,
        "Content-Type": mime,
      };
      if (key.startsWith("eyJ")) {
        uploadHeaders.Authorization = `Bearer ${key}`;
      }
      const resp = await fetch(uploadUrl, {
        method: "POST",
        headers: uploadHeaders,
        body: blob,
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.message || err.error || "Photo upload failed");
      }
      return {
        photo_url: `${sbBase()}/storage/v1/object/public/family-photos/${fileName}`,
      };
    },

    async listSubmissions(status = "") {
      if (isGoogleMode()) return gsPost("list_submissions", { status });
      if (!isSupabaseMode()) {
        return localRequest(`/api/submissions${status ? `?status=${encodeURIComponent(status)}` : ""}`);
      }
      return sbRpc("list_submissions", { p_token: getToken(), p_status: status || null });
    },

    async createSubmission(body) {
      if (isGoogleMode()) {
        return gsPost("create_submission", {
          sub_action: body.action || "add_person",
          payload: body.payload || {},
          target_person_id: body.target_person_id || null,
        });
      }
      if (!isSupabaseMode()) {
        return localRequest("/api/submissions", {
          method: "POST",
          body: JSON.stringify(body),
        });
      }
      return sbRpc("create_submission", {
        p_token: getToken(),
        p_action: body.action || "add_person",
        p_payload: body.payload || {},
        p_target_person_id: body.target_person_id || null,
      });
    },

    async approveSubmission(id, body = {}) {
      if (isGoogleMode()) {
        return gsPost("approve_submission", {
          submission_id: id,
          override_payload: body.payload || null,
          admin_note: body.admin_note || "",
        });
      }
      if (!isSupabaseMode()) {
        return localRequest(`/api/admin/submissions/${id}/approve`, {
          method: "POST",
          body: JSON.stringify(body),
        });
      }
      return sbRpc("approve_submission", {
        p_token: getToken(),
        p_submission_id: id,
        p_override_payload: body.payload || null,
        p_admin_note: body.admin_note || "",
      });
    },

    async rejectSubmission(id, adminNote = "") {
      if (isGoogleMode()) {
        return gsPost("reject_submission", { submission_id: id, admin_note: adminNote || "" });
      }
      if (!isSupabaseMode()) {
        return localRequest(`/api/admin/submissions/${id}/reject`, {
          method: "POST",
          body: JSON.stringify({ admin_note: adminNote }),
        });
      }
      return sbRpc("reject_submission", {
        p_token: getToken(),
        p_submission_id: id,
        p_admin_note: adminNote || "",
      });
    },

    async createPerson(body) {
      if (isGoogleMode()) return gsPost("admin_create_person", { data: body });
      if (!isSupabaseMode()) {
        return localRequest("/api/admin/people", {
          method: "POST",
          body: JSON.stringify(body),
        });
      }
      return sbRpc("admin_create_person", { p_token: getToken(), p_data: body });
    },

    async updatePerson(id, body) {
      if (isGoogleMode()) return gsPost("admin_update_person", { person_id: id, data: body });
      if (!isSupabaseMode()) {
        return localRequest(`/api/admin/people/${id}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
      }
      return sbRpc("admin_update_person", {
        p_token: getToken(),
        p_person_id: id,
        p_data: body,
      });
    },

    async deletePerson(id) {
      if (isGoogleMode()) return gsPost("admin_delete_person", { person_id: id });
      if (!isSupabaseMode()) {
        return localRequest(`/api/admin/people/${id}`, { method: "DELETE" });
      }
      return sbRpc("admin_delete_person", { p_token: getToken(), p_person_id: id });
    },

    async deleteRelationship(id) {
      if (isGoogleMode()) return gsPost("admin_delete_relationship", { rel_id: id });
      if (!isSupabaseMode()) {
        return localRequest(`/api/admin/relationships/${id}`, { method: "DELETE" });
      }
      return sbRpc("admin_delete_relationship", { p_token: getToken(), p_rel_id: id });
    },

    async listTokens() {
      if (isGoogleMode()) return gsPost("admin_list_tokens");
      if (!isSupabaseMode()) return localRequest("/api/admin/tokens");
      return sbRpc("admin_list_tokens", { p_token: getToken() });
    },

    async createToken(body) {
      if (isGoogleMode()) {
        return gsPost("admin_create_token", {
          label: body.label || "",
          role: body.role || "contributor",
          custom_code: body.token_code || "",
          scope_person_id: body.scope_person_id || null,
        });
      }
      if (!isSupabaseMode()) {
        return localRequest("/api/admin/tokens", {
          method: "POST",
          body: JSON.stringify(body),
        });
      }
      return sbRpc("admin_create_token", {
        p_token: getToken(),
        p_label: body.label || "",
        p_role: body.role || "contributor",
        p_custom_code: body.token_code || "",
      });
    },

    async updateToken(id, body) {
      if (isGoogleMode()) {
        const hasScope = Object.prototype.hasOwnProperty.call(body, "scope_person_id");
        return gsPost("admin_update_token", {
          token_id: id,
          is_active: typeof body.is_active === "boolean" ? body.is_active : null,
          label: body.label || null,
          role: body.role || null,
          has_scope_update: hasScope,
          scope_person_id: hasScope ? (body.scope_person_id || null) : null,
        });
      }
      if (!isSupabaseMode()) {
        return localRequest(`/api/admin/tokens/${id}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
      }
      return sbRpc("admin_update_token", {
        p_token: getToken(),
        p_token_id: id,
        p_is_active: typeof body.is_active === "boolean" ? body.is_active : null,
        p_label: body.label || null,
        p_role: body.role || null,
      });
    },

    async updateSettings(body) {
      if (isGoogleMode()) {
        return gsPost("admin_update_settings", {
          site_title: body.site_title || "Our Family Archive",
          site_subtitle: body.site_subtitle || "",
        });
      }
      if (!isSupabaseMode()) {
        return localRequest("/api/admin/settings", {
          method: "PUT",
          body: JSON.stringify(body),
        });
      }
      return sbRpc("admin_update_settings", {
        p_token: getToken(),
        p_site_title: body.site_title || "Our Family Archive",
        p_site_subtitle: body.site_subtitle || "",
      });
    },

    async resetTree() {
      if (isGoogleMode()) return gsPost("admin_reset_tree");
      if (!isSupabaseMode()) {
        return localRequest("/api/admin/reset", { method: "POST", body: "{}" });
      }
      return sbRpc("admin_reset_tree", { p_token: getToken() });
    },

    async recordVisit(visitorId, deviceType) {
      if (isGoogleMode()) {
        try {
          await gsPost("record_visit", { visitor_id: visitorId, device_type: deviceType });
        } catch {}
        return;
      }
      if (!isSupabaseMode()) return;
      try {
        await sbRpc("record_visit", {
          p_visitor_id: visitorId,
          p_device_type: deviceType,
        });
      } catch {}
    },

    async getVisitorStats() {
      if (isGoogleMode()) return gsPost("admin_get_visitor_stats");
      if (!isSupabaseMode()) {
        return {
          unique_all_time: 0,
          unique_7d: 0,
          unique_30d: 0,
          total_views: 0,
          mobile_visitors: 0,
          desktop_visitors: 0,
        };
      }
      return sbRpc("admin_get_visitor_stats", { p_token: getToken() });
    },
  };
})();
