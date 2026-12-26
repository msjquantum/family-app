/**
 * ============================================================================
 * Our Family Archive — Google Sheets + Google Drive Backend (Apps Script)
 * ============================================================================
 * 100% free, lives entirely inside your Google account, never pauses.
 *
 * SETUP (3 minutes):
 * 1. Open https://script.google.com -> New project -> name it "Family Archive Backend"
 * 2. Paste this entire file into Code.gs and click Save.
 * 3. First-time setup & migration from Supabase:
 *      - Run `setupAndMigrateFromSupabase` (paste your current Admin token into
 *        MIGRATE_ADMIN_TOKEN below temporarily, run it once, then clear it!).
 *      - This creates your Google Sheet ("Family Archive Database"), your Drive
 *        folder ("Family Archive Photos"), and copies ALL existing people,
 *        relationships, tokens, settings, and photos from Supabase into Google!
 * 4. Deploy as Web App:
 *      - Click Deploy -> New deployment -> Type: Web app
 *      - Execute as: Me
 *      - Who has access: Anyone
 *      - Click Deploy and copy the Web App URL (ends with /exec).
 * 5. Paste that URL into `family-app/public/js/config.js` as `googleScriptUrl`
 *    and run `git push`!
 */

const DB_SHEET_NAME = "Family Archive Database";
const PHOTOS_FOLDER_NAME = "Family Archive Photos";

// Temporary settings used ONLY when running `setupAndMigrateFromSupabase()` once:
const SUPABASE_URL = "https://lyrktjvpnaynrrcrvcaj.supabase.co";
const SUPABASE_KEY = "sb_publishable_4NidsUHeDXldf2wXg0gnVw_vdLE_CfJ";
const MIGRATE_ADMIN_TOKEN = ""; // <-- Paste your current Admin token here before running migration, then clear it!

const SCHEMAS = {
  settings: ["key", "value"],
  people: [
    "id", "full_name", "maiden_name", "gender", "birth_year", "death_year",
    "marriage_date", "is_living", "birthplace", "branch", "bio", "photo_url",
    "created_at", "updated_at"
  ],
  relationships: ["id", "type", "person1_id", "person2_id"],
  tokens: ["id", "token_code", "label", "role", "is_active", "created_at", "last_used_at", "scope_person_id"],
  submissions: [
    "id", "token_id", "submitter_label", "action", "target_person_id",
    "payload_json", "status", "admin_note", "created_at", "reviewed_at"
  ],
  visits: ["id", "visitor_id", "visit_date", "device_type", "views", "first_seen_at", "last_seen_at"],
};

// ============================================================================
// HTTP Entry Points (CORS-clean: GET + text/plain POST)
// ============================================================================
const TREE_CACHE_PUBLIC_KEY = "family_tree_public_v2";
const TREE_CACHE_FULL_KEY = "family_tree_full_v2";
const TREE_CACHE_SECONDS = 300; // 5 minutes in Apps Script RAM cache

function invalidateTreeCache_() {
  try {
    const cache = CacheService.getScriptCache();
    cache.remove(TREE_CACHE_PUBLIC_KEY);
    cache.remove(TREE_CACHE_FULL_KEY);
  } catch (_) {}
}

function maskFirstName_(name) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/\s+/);
  const first = parts[0];
  const maskedFirst = /^[A-Za-z]\.$/.test(first) ? first : first.charAt(0).toUpperCase() + ".";
  if (parts.length === 1) return maskedFirst;
  return [maskedFirst].concat(parts.slice(1)).join(" ");
}

function computeBranchScope_(anchorId, people, relationships) {
  const idNum = Number(anchorId);
  const byId = {};
  const parentsOf = {};
  const childrenOf = {};
  const spousesOf = {};
  people.forEach(function (p) {
    const pid = Number(p.id);
    byId[pid] = true;
    parentsOf[pid] = [];
    childrenOf[pid] = [];
    spousesOf[pid] = [];
  });
  if (!idNum || !byId[idNum]) {
    return { anchorId: idNum, allowedIds: {}, descendantsAndSelf: {} };
  }
  relationships.forEach(function (r) {
    const p1 = Number(r.person1_id);
    const p2 = Number(r.person2_id);
    if (!byId[p1] || !byId[p2]) return;
    if (r.type === "parent_child") {
      parentsOf[p2].push(p1);
      childrenOf[p1].push(p2);
    } else if (r.type === "spouse") {
      spousesOf[p1].push(p2);
      spousesOf[p2].push(p1);
    }
  });

  // 1. Anchor + descendants below it
  const descendantsAndSelf = {};
  descendantsAndSelf[idNum] = true;
  const downQ = [idNum];
  while (downQ.length) {
    const cur = downQ.shift();
    (childrenOf[cur] || []).forEach(function (cid) {
      if (!descendantsAndSelf[cid]) {
        descendantsAndSelf[cid] = true;
        downQ.push(cid);
      }
    });
  }
  Object.keys(descendantsAndSelf).forEach(function (k) {
    (spousesOf[Number(k)] || []).forEach(function (sid) {
      descendantsAndSelf[sid] = true;
    });
  });

  // 2. Ancestors above anchor (never walk down -> excludes parallel branches)
  const ancestors = {};
  const visitedUp = {};
  visitedUp[idNum] = true;
  const upQ = [idNum];
  while (upQ.length) {
    const cur = upQ.shift();
    (parentsOf[cur] || []).forEach(function (pid) {
      if (!visitedUp[pid]) {
        visitedUp[pid] = true;
        ancestors[pid] = true;
        upQ.push(pid);
      }
    });
  }
  Object.keys(ancestors).forEach(function (k) {
    (spousesOf[Number(k)] || []).forEach(function (sid) {
      ancestors[sid] = true;
    });
  });

  const allowedIds = {};
  Object.keys(descendantsAndSelf).forEach(function (k) { allowedIds[k] = true; });
  Object.keys(ancestors).forEach(function (k) { allowedIds[k] = true; });
  return { anchorId: idNum, allowedIds: allowedIds, descendantsAndSelf: descendantsAndSelf };
}

function assertInBranchScope_(tok, actionType, targetPersonId, data) {
  if (!tok || tok.role === "admin") return;
  const scopeId = tok.scope_person_id ? Number(tok.scope_person_id) : null;
  if (!scopeId) return;

  const full = getTreeData_();
  const scope = computeBranchScope_(scopeId, full.people, full.relationships);
  const allowed = scope.allowedIds;
  const desc = scope.descendantsAndSelf;

  if (actionType === "edit_person" || actionType === "delete_person") {
    const tid = Number(targetPersonId);
    if (!tid || !allowed[tid]) {
      throw new Error("Outside your assigned branch scope");
    }
    return;
  }

  if (actionType === "delete_relationship") {
    const rels = readTable_("relationships");
    const rel = rels.find(function (r) { return Number(r.id) === Number(targetPersonId); });
    if (rel && (!allowed[Number(rel.person1_id)] || !allowed[Number(rel.person2_id)])) {
      throw new Error("Outside your assigned branch scope");
    }
    return;
  }

  if (actionType === "add_person") {
    const relType = String((data && data.relation_type) || "").trim();
    const relId = Number(data && data.related_person_id);
    if (!relId || !allowed[relId]) {
      throw new Error("Must link new member to a relative inside your assigned branch");
    }
    if (["child_of", "son_of", "daughter_of"].indexOf(relType) !== -1 && !desc[relId]) {
      throw new Error("Cannot add a child under an ancestor above your branch anchor (parallel branch)");
    }
    if (["sibling_of", "brother_of", "sister_of"].indexOf(relType) !== -1 && (!desc[relId] || relId === scopeId)) {
      throw new Error("Cannot add a sibling in a parallel branch");
    }
  }
}

function redactPublicTree_(treeData, allowedIdsMap) {
  const people = (treeData && treeData.people) || [];
  const relationships = (treeData && treeData.relationships) || [];
  if (!people.length) return treeData;

  const byId = {};
  const gen = {};
  people.forEach(function (p) {
    byId[p.id] = true;
    gen[p.id] = 0;
  });

  for (let iter = 0; iter < people.length + 2; iter++) {
    let changed = false;
    for (let i = 0; i < relationships.length; i++) {
      const r = relationships[i];
      if (!byId[r.person1_id] || !byId[r.person2_id]) continue;
      if (r.type === "parent_child") {
        if (gen[r.person2_id] < gen[r.person1_id] + 1) {
          gen[r.person2_id] = gen[r.person1_id] + 1;
          changed = true;
        }
      } else if (r.type === "spouse") {
        const m = Math.max(gen[r.person1_id], gen[r.person2_id]);
        if (gen[r.person1_id] !== m) { gen[r.person1_id] = m; changed = true; }
        if (gen[r.person2_id] !== m) { gen[r.person2_id] = m; changed = true; }
      }
    }
    if (!changed) break;
  }

  let maxGen = 0;
  people.forEach(function (p) {
    if (gen[p.id] > maxGen) maxGen = gen[p.id];
  });

  const redactedPeople = people.map(function (p) {
    if (allowedIdsMap && allowedIdsMap[p.id]) {
      return Object.assign({}, p);
    }
    const g = gen[p.id] || 0;
    const copy = Object.assign({}, p);
    if (g >= maxGen - 3) {
      copy.full_name = maskFirstName_(copy.full_name);
      copy.birth_year = "";
    }
    if (g >= maxGen - 2) {
      copy.photo_url = "";
    }
    return copy;
  });

  return {
    settings: treeData.settings,
    people: redactedPeople,
    relationships: relationships,
  };
}

function getTreeJsonForAuth_(isAuthed) {
  const cache = CacheService.getScriptCache();
  const key = isAuthed ? TREE_CACHE_FULL_KEY : TREE_CACHE_PUBLIC_KEY;
  const cached = cache.get(key);
  if (cached) return cached;

  const fullTree = getTreeData_();
  const result = isAuthed ? fullTree : redactPublicTree_(fullTree);
  const json = JSON.stringify(result);
  try { cache.put(key, json, TREE_CACHE_SECONDS); } catch (_) {}
  return json;
}

function getTreeJsonForSession_(sess) {
  if (!sess || !sess.authenticated) {
    return getTreeJsonForAuth_(false);
  }
  const fullJson = getTreeJsonForAuth_(true);
  if (sess.role === "admin" || !sess.scope_person_id) {
    return fullJson;
  }
  const full = JSON.parse(fullJson);
  const scope = computeBranchScope_(sess.scope_person_id, full.people, full.relationships);
  return JSON.stringify(redactPublicTree_(full, scope.allowedIds));
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const action = params.action || "get_tree";
    if (action === "get_tree") {
      const token = String(params.token || "").trim();
      const sess = token ? verifyToken_(token, false) : { authenticated: false };
      const json = getTreeJsonForSession_(sess);
      return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
    }
    return jsonOut_({ ok: true, message: "Family Archive Google Backend is running" });
  } catch (err) {
    return jsonOut_({ error: err.message || String(err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const raw = (e && e.postData && e.postData.contents) || "{}";
    const body = JSON.parse(raw);
    const action = String(body.action || "");
    const token = String(body.token || "");

    // Read-only actions don't need write lock
    if (action === "get_tree") {
      const sess = token ? verifyToken_(token, false) : { authenticated: false };
      const json = getTreeJsonForSession_(sess);
      return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
    }
    if (action === "get_session") return jsonOut_(verifyToken_(token, false));
    if (action === "list_submissions") return jsonOut_(listSubmissions_(token, body.status || ""));
    if (action === "admin_list_tokens") return jsonOut_(adminListTokens_(token));
    if (action === "admin_get_visitor_stats") return jsonOut_(adminGetVisitorStats_(token));

    // Mutating actions acquire script lock to prevent race conditions
    lock.waitLock(15000);
    try {
      const mutatesTree = [
        "approve_submission",
        "admin_create_person",
        "admin_update_person",
        "admin_delete_person",
        "admin_delete_relationship",
        "admin_update_settings",
        "admin_reset_tree",
      ].indexOf(action) !== -1;

      let result;
      switch (action) {
        case "verify_token":
          result = verifyToken_(token, true);
          break;
        case "upload_photo":
          result = uploadPhoto_(token, body.image_data || "");
          break;
        case "create_submission":
          result = createSubmission_(token, body.sub_action, body.payload || {}, body.target_person_id);
          break;
        case "approve_submission":
          result = approveSubmission_(token, Number(body.submission_id), body.override_payload || null, body.admin_note || "");
          break;
        case "reject_submission":
          result = rejectSubmission_(token, Number(body.submission_id), body.admin_note || "");
          break;
        case "admin_create_person":
          result = adminCreatePerson_(token, body.data || {});
          break;
        case "admin_update_person":
          result = adminUpdatePerson_(token, Number(body.person_id), body.data || {});
          break;
        case "admin_delete_person":
          result = adminDeletePerson_(token, Number(body.person_id));
          break;
        case "admin_delete_relationship":
          result = adminDeleteRelationship_(token, Number(body.rel_id));
          break;
        case "admin_create_token":
          result = adminCreateToken_(token, body.label || "", body.role || "contributor", body.custom_code || "", body.scope_person_id);
          break;
        case "admin_update_token":
          result = adminUpdateToken_(token, Number(body.token_id), body.is_active, body.label, body.role, body.has_scope_update ? body.scope_person_id : undefined);
          break;
        case "admin_update_settings":
          result = adminUpdateSettings_(token, body.site_title || "", body.site_subtitle || "");
          break;
        case "admin_reset_tree":
          result = adminResetTree_(token);
          break;
        case "record_visit":
          result = recordVisit_(body.visitor_id || "", body.device_type || "desktop");
          break;
        default:
          return jsonOut_({ error: "Unknown action: " + action });
      }
      if (mutatesTree) invalidateTreeCache_();
      return jsonOut_(result);
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return jsonOut_({ error: err.message || String(err) });
  }
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ============================================================================
// Spreadsheet & Drive Helpers
// ============================================================================
let _cachedDb = null;

function getDb_(ensure) {
  if (_cachedDb) return _cachedDb;
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty("DB_SHEET_ID");
  let ss = null;
  if (id) {
    try { ss = SpreadsheetApp.openById(id); } catch (_) { ss = null; }
  }
  if (!ss) {
    const it = DriveApp.getFilesByName(DB_SHEET_NAME);
    if (it.hasNext()) {
      ss = SpreadsheetApp.open(it.next());
    } else {
      ss = SpreadsheetApp.create(DB_SHEET_NAME);
    }
    props.setProperty("DB_SHEET_ID", ss.getId());
    ensureSheets_(ss);
  } else if (ensure) {
    ensureSheets_(ss);
  }
  _cachedDb = ss;
  return ss;
}

function ensureSheets_(ss) {
  Object.keys(SCHEMAS).forEach(function (name) {
    let sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name);
      sh.appendRow(SCHEMAS[name]);
    } else if (sh.getLastRow() === 0) {
      sh.appendRow(SCHEMAS[name]);
    } else {
      const existingHeaders = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
      SCHEMAS[name].forEach(function (col) {
        if (existingHeaders.indexOf(col) === -1) {
          existingHeaders.push(col);
          sh.getRange(1, existingHeaders.length).setValue(col);
        }
      });
    }
  });
  });
  // Remove default empty "Sheet1" if present
  const defaultSheet = ss.getSheetByName("Sheet1");
  if (defaultSheet && ss.getSheets().length > 1 && defaultSheet.getLastRow() <= 1) {
    try { ss.deleteSheet(defaultSheet); } catch (_) {}
  }
}

function getPhotosFolder_() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty("PHOTOS_FOLDER_ID");
  let folder = null;
  if (id) {
    try { folder = DriveApp.getFolderById(id); } catch (_) { folder = null; }
  }
  if (!folder) {
    const it = DriveApp.getFoldersByName(PHOTOS_FOLDER_NAME);
    folder = it.hasNext() ? it.next() : DriveApp.createFolder(PHOTOS_FOLDER_NAME);
    folder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    props.setProperty("PHOTOS_FOLDER_ID", folder.getId());
  }
  return folder;
}

function readTable_(name) {
  const ss = getDb_();
  const sh = ss.getSheetByName(name);
  const data = sh.getDataRange().getValues();
  if (data.length <= 1) return [];
  const headers = data[0];
  const rows = [];
  for (let i = 1; i < data.length; i++) {
    const obj = { _row: i + 1 };
    let empty = true;
    for (let c = 0; c < headers.length; c++) {
      const v = data[i][c];
      if (v !== "" && v !== null && v !== undefined) empty = false;
      obj[headers[c]] = v;
    }
    if (!empty) rows.push(obj);
  }
  return rows;
}

function nextId_(rows) {
  let maxId = 0;
  rows.forEach(function (r) {
    const n = Number(r.id) || 0;
    if (n > maxId) maxId = n;
  });
  return maxId + 1;
}

function appendRowObj_(name, obj) {
  const ss = getDb_();
  const sh = ss.getSheetByName(name);
  const cols = SCHEMAS[name];
  const row = cols.map(function (c) {
    const v = obj[c];
    return v === undefined || v === null ? "" : v;
  });
  sh.appendRow(row);
}

function updateRowObj_(name, rowNum, obj) {
  const ss = getDb_();
  const sh = ss.getSheetByName(name);
  const cols = SCHEMAS[name];
  const row = cols.map(function (c) {
    const v = obj[c];
    return v === undefined || v === null ? "" : v;
  });
  sh.getRange(rowNum, 1, 1, cols.length).setValues([row]);
}

function cleanObj_(row) {
  const copy = Object.assign({}, row);
  delete copy._row;
  return copy;
}

function nowIso_() {
  return new Date().toISOString();
}

function todayStr_() {
  return Utilities.formatDate(new Date(), "UTC", "yyyy-MM-dd");
}

// ============================================================================
// Auth & Role Verification
// ============================================================================
function checkRole_(tokenCode, minRole) {
  const code = String(tokenCode || "").trim();
  if (!code) throw new Error("Valid access token required");
  const tokens = readTable_("tokens");
  const tok = tokens.find(function (t) {
    return String(t.token_code).trim() === code && (t.is_active === true || String(t.is_active).toLowerCase() === "true" || Number(t.is_active) === 1);
  });
  if (!tok) throw new Error("Invalid or revoked access token");

  const levels = { viewer: 0, contributor: 1, owner: 2, admin: 3 };
  const tokLvl = levels[tok.role] !== undefined ? levels[tok.role] : 0;
  const reqLvl = levels[minRole || "contributor"] !== undefined ? levels[minRole || "contributor"] : 1;
  if (tokLvl < reqLvl) throw new Error("Insufficient privileges (" + minRole + " required)");
  return tok;
}

function verifyToken_(tokenCode, touch) {
  const code = String(tokenCode || "").trim();
  if (!code) return { authenticated: false, role: "viewer", label: "Guest" };
  const tokens = readTable_("tokens");
  const tok = tokens.find(function (t) {
    return String(t.token_code).trim() === code && (t.is_active === true || String(t.is_active).toLowerCase() === "true" || Number(t.is_active) === 1);
  });
  if (!tok) {
    if (touch) throw new Error("Invalid or revoked access token");
    return { authenticated: false, role: "viewer", label: "Guest" };
  }
  if (touch) {
    tok.last_used_at = nowIso_();
    updateRowObj_("tokens", tok._row, tok);
  }
  return {
    authenticated: true,
    role: tok.role,
    label: tok.label,
    token_id: Number(tok.id),
    scope_person_id: tok.scope_person_id ? Number(tok.scope_person_id) : null,
  };
}

// ============================================================================
// Tree & People
// ============================================================================
function normalizePerson_(r) {
  return {
    id: Number(r.id),
    full_name: String(r.full_name || ""),
    maiden_name: String(r.maiden_name || ""),
    gender: String(r.gender || ""),
    birth_year: String(r.birth_year || ""),
    death_year: String(r.death_year || ""),
    marriage_date: String(r.marriage_date || ""),
    is_living: Number(r.is_living) === 1 || r.is_living === true ? 1 : 0,
    birthplace: String(r.birthplace || ""),
    branch: String(r.branch || ""),
    bio: String(r.bio || ""),
    photo_url: String(r.photo_url || ""),
    created_at: String(r.created_at || ""),
    updated_at: String(r.updated_at || ""),
  };
}

function getTreeData_() {
  const settingsRows = readTable_("settings");
  const settings = {};
  settingsRows.forEach(function (r) { settings[String(r.key)] = String(r.value); });

  const people = readTable_("people")
    .map(normalizePerson_)
    .sort(function (a, b) { return a.id - b.id; });

  const relationships = readTable_("relationships")
    .map(function (r) {
      return {
        id: Number(r.id),
        type: String(r.type),
        person1_id: Number(r.person1_id),
        person2_id: Number(r.person2_id),
      };
    })
    .sort(function (a, b) { return a.id - b.id; });

  return { settings: settings, people: people, relationships: relationships };
}

function addRelationshipIfMissing_(type, p1, p2) {
  p1 = Number(p1);
  p2 = Number(p2);
  if (!p1 || !p2 || p1 === p2) return;
  if (type === "spouse" && p1 > p2) {
    const tmp = p1; p1 = p2; p2 = tmp;
  }
  const rels = readTable_("relationships");
  const exists = rels.some(function (r) {
    return r.type === type && Number(r.person1_id) === p1 && Number(r.person2_id) === p2;
  });
  if (exists) return;
  appendRowObj_("relationships", {
    id: nextId_(rels),
    type: type,
    person1_id: p1,
    person2_id: p2,
  });
}

function applyOptionalLink_(newId, data) {
  const relType = String((data && data.relation_type) || "").trim();
  const relId = Number(data && data.related_person_id);
  if (!relType || !relId || relId === Number(newId)) return;

  if (["child_of", "son_of", "daughter_of"].indexOf(relType) !== -1) {
    addRelationshipIfMissing_("parent_child", relId, newId);
    const spId = Number(data.second_parent_id);
    if (spId && spId !== Number(newId) && spId !== relId) {
      addRelationshipIfMissing_("parent_child", spId, newId);
    }
  } else if (["parent_of", "father_of", "mother_of"].indexOf(relType) !== -1) {
    addRelationshipIfMissing_("parent_child", newId, relId);
  } else if (["spouse_of", "wife_of", "husband_of"].indexOf(relType) !== -1) {
    addRelationshipIfMissing_("spouse", newId, relId);
  } else if (["sibling_of", "brother_of", "sister_of"].indexOf(relType) !== -1) {
    const rels = readTable_("relationships");
    rels.forEach(function (r) {
      if (r.type === "parent_child" && Number(r.person2_id) === relId) {
        addRelationshipIfMissing_("parent_child", Number(r.person1_id), newId);
      }
    });
  }
}

function insertPersonRecord_(data) {
  const fullName = String(data.full_name || "").trim();
  if (!fullName) throw new Error("Full name is required");
  const people = readTable_("people");
  const death = String(data.death_year || "").trim();
  const isLiving = death ? 0 : (data.is_living === 1 || data.is_living === true || data.is_living === "1" ? 1 : 0);
  const now = nowIso_();
  const rec = {
    id: nextId_(people),
    full_name: fullName,
    maiden_name: String(data.maiden_name || "").trim(),
    gender: String(data.gender || "").trim().toLowerCase(),
    birth_year: String(data.birth_year || "").trim(),
    death_year: death,
    marriage_date: String(data.marriage_date || "").trim(),
    is_living: isLiving,
    birthplace: String(data.birthplace || "").trim(),
    branch: String(data.branch || "").trim(),
    bio: String(data.bio || "").trim(),
    photo_url: String(data.photo_url || "").trim(),
    created_at: now,
    updated_at: now,
  };
  appendRowObj_("people", rec);
  applyOptionalLink_(rec.id, data);
  return normalizePerson_(rec);
}

function updatePersonRecord_(personId, data) {
  const people = readTable_("people");
  const existing = people.find(function (p) { return Number(p.id) === Number(personId); });
  if (!existing) throw new Error("Person not found");

  const death = data.death_year !== undefined ? String(data.death_year || "").trim() : String(existing.death_year || "");
  const isLiving = death
    ? 0
    : data.is_living !== undefined
    ? (data.is_living === 1 || data.is_living === true || data.is_living === "1" ? 1 : 0)
    : Number(existing.is_living);

  let photoUrl = String(existing.photo_url || "");
  if (data.remove_photo === true || data.remove_photo === "true" || data.remove_photo === 1) {
    photoUrl = "";
  } else if (data.photo_url && String(data.photo_url).trim()) {
    photoUrl = String(data.photo_url).trim();
  }

  const updated = {
    id: Number(existing.id),
    full_name: data.full_name && String(data.full_name).trim() ? String(data.full_name).trim() : String(existing.full_name),
    maiden_name: data.maiden_name !== undefined ? String(data.maiden_name || "").trim() : String(existing.maiden_name || ""),
    gender: data.gender !== undefined ? String(data.gender || "").trim().toLowerCase() : String(existing.gender || ""),
    birth_year: data.birth_year !== undefined ? String(data.birth_year || "").trim() : String(existing.birth_year || ""),
    death_year: death,
    marriage_date: data.marriage_date !== undefined ? String(data.marriage_date || "").trim() : String(existing.marriage_date || ""),
    is_living: isLiving,
    birthplace: data.birthplace !== undefined ? String(data.birthplace || "").trim() : String(existing.birthplace || ""),
    branch: data.branch !== undefined ? String(data.branch || "").trim() : String(existing.branch || ""),
    bio: data.bio !== undefined ? String(data.bio || "").trim() : String(existing.bio || ""),
    photo_url: photoUrl,
    created_at: String(existing.created_at || nowIso_()),
    updated_at: nowIso_(),
  };
  updateRowObj_("people", existing._row, updated);
  applyOptionalLink_(updated.id, data);
  return normalizePerson_(updated);
}

function adminCreatePerson_(token, data) {
  const tok = checkRole_(token, "owner");
  assertInBranchScope_(tok, "add_person", null, data);
  return { person: insertPersonRecord_(data) };
}

function adminUpdatePerson_(token, personId, data) {
  const tok = checkRole_(token, "owner");
  assertInBranchScope_(tok, "edit_person", personId, data);
  return { person: updatePersonRecord_(personId, data) };
}

function adminDeletePerson_(token, personId) {
  const tok = checkRole_(token, "owner");
  assertInBranchScope_(tok, "delete_person", personId, null);
  const ss = getDb_();
  const people = readTable_("people");
  const target = people.find(function (p) { return Number(p.id) === Number(personId); });
  if (target) {
    ss.getSheetByName("people").deleteRow(target._row);
  }
  // Cascade delete relationships
  const rels = readTable_("relationships");
  const relSheet = ss.getSheetByName("relationships");
  for (let i = rels.length - 1; i >= 0; i--) {
    if (Number(rels[i].person1_id) === Number(personId) || Number(rels[i].person2_id) === Number(personId)) {
      relSheet.deleteRow(rels[i]._row);
    }
  }
  return { ok: true };
}

function adminDeleteRelationship_(token, relId) {
  const tok = checkRole_(token, "owner");
  assertInBranchScope_(tok, "delete_relationship", relId, null);
  const rels = readTable_("relationships");
  const target = rels.find(function (r) { return Number(r.id) === Number(relId); });
  if (target) {
    getDb_().getSheetByName("relationships").deleteRow(target._row);
  }
  return { ok: true };
}

// ============================================================================
// Photo Upload to Google Drive (<= 2 MB)
// ============================================================================
function uploadPhoto_(token, imageDataUrl) {
  checkRole_(token, "contributor");
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(String(imageDataUrl || "").trim());
  if (!m) throw new Error("Invalid image data URL");
  const mime = m[1].toLowerCase();
  const bytes = Utilities.base64Decode(m[2]);
  if (bytes.length > 2 * 1024 * 1024) throw new Error("Image exceeds 2 MB limit");

  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  const fileName = Date.now() + "-" + Math.random().toString(36).slice(2, 10) + "." + ext;
  const blob = Utilities.newBlob(bytes, mime, fileName);
  const folder = getPhotosFolder_();
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  return {
    photo_url: "https://lh3.googleusercontent.com/d/" + file.getId() + "=w1600",
  };
}

// ============================================================================
// Submissions & Approval Queue
// ============================================================================
function formatSubmission_(r) {
  let payload = {};
  try { payload = JSON.parse(String(r.payload_json || "{}")); } catch (_) {}
  return {
    id: Number(r.id),
    token_id: r.token_id ? Number(r.token_id) : null,
    submitter_label: String(r.submitter_label || ""),
    action: String(r.action || ""),
    target_person_id: r.target_person_id ? Number(r.target_person_id) : null,
    payload: payload,
    status: String(r.status || "pending"),
    admin_note: String(r.admin_note || ""),
    created_at: String(r.created_at || ""),
    reviewed_at: String(r.reviewed_at || ""),
  };
}

function listSubmissions_(token, statusFilter) {
  const tok = checkRole_(token, "contributor");
  let subs = readTable_("submissions").map(formatSubmission_);
  if (tok.role !== "admin") {
    subs = subs.filter(function (s) { return s.token_id === Number(tok.id); });
  }
  if (statusFilter) {
    subs = subs.filter(function (s) { return s.status === statusFilter; });
  }
  subs.sort(function (a, b) {
    const sa = a.status === "pending" ? 0 : 1;
    const sb = b.status === "pending" ? 0 : 1;
    return sa - sb || b.id - a.id;
  });
  return { submissions: subs };
}

function createSubmission_(token, subAction, payload, targetPersonId) {
  const tok = checkRole_(token, "contributor");
  if (subAction !== "add_person" && subAction !== "edit_person") {
    throw new Error("Invalid action");
  }
  assertInBranchScope_(tok, subAction, targetPersonId, payload);
  const subs = readTable_("submissions");
  const rec = {
    id: nextId_(subs),
    token_id: Number(tok.id),
    submitter_label: String(tok.label),
    action: subAction,
    target_person_id: targetPersonId ? Number(targetPersonId) : "",
    payload_json: JSON.stringify(payload || {}),
    status: "pending",
    admin_note: "",
    created_at: nowIso_(),
    reviewed_at: "",
  };
  appendRowObj_("submissions", rec);
  return { submission: formatSubmission_(rec) };
}

function approveSubmission_(token, submissionId, overridePayload, adminNote) {
  checkRole_(token, "admin");
  const subs = readTable_("submissions");
  const row = subs.find(function (s) { return Number(s.id) === Number(submissionId); });
  if (!row) throw new Error("Submission not found");
  if (row.status !== "pending") throw new Error("Submission has already been reviewed");

  const payload = overridePayload || JSON.parse(String(row.payload_json || "{}"));
  let person = null;
  if (row.action === "add_person") {
    person = insertPersonRecord_(payload);
  } else if (row.action === "edit_person") {
    person = updatePersonRecord_(Number(row.target_person_id), payload);
  }

  row.status = "approved";
  row.payload_json = JSON.stringify(payload);
  row.admin_note = String(adminNote || "").trim();
  row.reviewed_at = nowIso_();
  updateRowObj_("submissions", row._row, row);
  return { submission: formatSubmission_(row), person: person };
}

function rejectSubmission_(token, submissionId, adminNote) {
  checkRole_(token, "admin");
  const subs = readTable_("submissions");
  const row = subs.find(function (s) { return Number(s.id) === Number(submissionId); });
  if (!row || row.status !== "pending") throw new Error("Pending submission not found");

  row.status = "rejected";
  row.admin_note = String(adminNote || "").trim();
  row.reviewed_at = nowIso_();
  updateRowObj_("submissions", row._row, row);
  return { submission: formatSubmission_(row) };
}

// ============================================================================
// Admin Token Management, Settings, Reset & Visitor Stats
// ============================================================================
function normalizeToken_(t) {
  return {
    id: Number(t.id),
    token_code: String(t.token_code),
    label: String(t.label),
    role: String(t.role),
    is_active: t.is_active === true || String(t.is_active).toLowerCase() === "true" || Number(t.is_active) === 1,
    created_at: String(t.created_at || ""),
    last_used_at: String(t.last_used_at || ""),
    scope_person_id: t.scope_person_id ? Number(t.scope_person_id) : null,
  };
}

function adminListTokens_(token) {
  checkRole_(token, "admin");
  const order = { admin: 0, owner: 1, contributor: 2, viewer: 3 };
  const tokens = readTable_("tokens")
    .map(normalizeToken_)
    .sort(function (a, b) { return (order[a.role] !== undefined ? order[a.role] : 9) - (order[b.role] !== undefined ? order[b.role] : 9) || b.id - a.id; });
  return { tokens: tokens };
}

function adminCreateToken_(token, label, role, customCode, scopePersonId) {
  checkRole_(token, "admin");
  ensureSheets_(getDb_());
  label = String(label || "").trim();
  if (!label) throw new Error("Token label is required");
  if (["viewer", "contributor", "owner", "admin"].indexOf(role) === -1) throw new Error("Invalid role");

  const tokens = readTable_("tokens");
  let code = String(customCode || "").trim().toUpperCase();
  if (!code) {
    const prefix = label.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || "FAMILY";
    code = prefix + "-" + (Math.floor(Math.random() * 9000) + 1000);
  }
  if (tokens.some(function (t) { return String(t.token_code).toUpperCase() === code; })) {
    throw new Error("Token code already exists");
  }
  const cleanScope = role !== "admin" && scopePersonId ? Number(scopePersonId) : "";
  const rec = {
    id: nextId_(tokens),
    token_code: code,
    label: label,
    role: role,
    is_active: true,
    created_at: nowIso_(),
    last_used_at: "",
    scope_person_id: cleanScope,
  };
  appendRowObj_("tokens", rec);
  return { token: normalizeToken_(rec) };
}

function adminUpdateToken_(token, tokenId, isActive, label, role, scopePersonId) {
  checkRole_(token, "admin");
  ensureSheets_(getDb_());
  const tokens = readTable_("tokens");
  const row = tokens.find(function (t) { return Number(t.id) === Number(tokenId); });
  if (!row) throw new Error("Token not found");
  if (role && ["viewer", "contributor", "owner", "admin"].indexOf(role) === -1) throw new Error("Invalid role");

  if (typeof isActive === "boolean") row.is_active = isActive;
  if (label && String(label).trim()) row.label = String(label).trim();
  if (role) row.role = role;
  if (scopePersonId !== undefined) {
    row.scope_person_id = row.role !== "admin" && scopePersonId ? Number(scopePersonId) : "";
  }
  if (row.role === "admin") {
    row.scope_person_id = "";
  }
  updateRowObj_("tokens", row._row, row);
  return { token: normalizeToken_(row) };
}

function adminUpdateSettings_(token, siteTitle, siteSubtitle) {
  checkRole_(token, "admin");
  const pairs = {
    site_title: String(siteTitle || "Our Family Archive").trim(),
    site_subtitle: String(siteSubtitle || "").trim(),
  };
  const rows = readTable_("settings");
  Object.keys(pairs).forEach(function (k) {
    const existing = rows.find(function (r) { return String(r.key) === k; });
    if (existing) {
      existing.value = pairs[k];
      updateRowObj_("settings", existing._row, existing);
    } else {
      appendRowObj_("settings", { key: k, value: pairs[k] });
    }
  });
  return { settings: pairs };
}

function adminResetTree_(token) {
  checkRole_(token, "admin");
  const ss = getDb_();
  ["submissions", "relationships", "people"].forEach(function (name) {
    const sh = ss.getSheetByName(name);
    if (sh.getLastRow() > 1) {
      sh.deleteRows(2, sh.getLastRow() - 1);
    }
  });
  return { ok: true };
}

function recordVisit_(visitorId, deviceType) {
  const vid = String(visitorId || "").trim().slice(0, 64);
  if (!vid) return { ok: true };
  const dev = deviceType === "mobile" ? "mobile" : "desktop";
  const today = todayStr_();
  const now = nowIso_();
  const visits = readTable_("visits");
  const existing = visits.find(function (v) {
    return String(v.visitor_id) === vid && String(v.visit_date).slice(0, 10) === today;
  });
  if (existing) {
    existing.views = (Number(existing.views) || 0) + 1;
    existing.device_type = dev;
    existing.last_seen_at = now;
    updateRowObj_("visits", existing._row, existing);
  } else {
    appendRowObj_("visits", {
      id: nextId_(visits),
      visitor_id: vid,
      visit_date: today,
      device_type: dev,
      views: 1,
      first_seen_at: now,
      last_seen_at: now,
    });
  }
  return { ok: true };
}

function adminGetVisitorStats_(token) {
  checkRole_(token, "admin");
  const visits = readTable_("visits");
  const nowMs = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const allSet = {};
  const d7Set = {};
  const d30Set = {};
  const mobSet = {};
  const deskSet = {};
  let totalViews = 0;

  visits.forEach(function (v) {
    const vid = String(v.visitor_id);
    const views = Number(v.views) || 1;
    totalViews += views;
    allSet[vid] = true;
    if (v.device_type === "mobile") mobSet[vid] = true;
    else deskSet[vid] = true;

    const dtMs = new Date(String(v.visit_date).slice(0, 10) + "T00:00:00Z").getTime();
    if (!isNaN(dtMs)) {
      const ageDays = (nowMs - dtMs) / dayMs;
      if (ageDays <= 7.5) d7Set[vid] = true;
      if (ageDays <= 30.5) d30Set[vid] = true;
    }
  });

  return {
    unique_all_time: Object.keys(allSet).length,
    unique_7d: Object.keys(d7Set).length,
    unique_30d: Object.keys(d30Set).length,
    total_views: totalViews,
    mobile_visitors: Object.keys(mobSet).length,
    desktop_visitors: Object.keys(deskSet).length,
  };
}

// ============================================================================
// ONE-CLICK MIGRATION FROM SUPABASE -> GOOGLE SHEETS + GOOGLE DRIVE
// ============================================================================
function setupAndMigrateFromSupabase() {
  const ss = getDb_(true);
  const folder = getPhotosFolder_();
  invalidateTreeCache_();

  const sbGet = function (table, query) {
    const resp = UrlFetchApp.fetch(SUPABASE_URL + "/rest/v1/" + table + "?" + query, {
      headers: { apikey: SUPABASE_KEY },
      muteHttpExceptions: true,
    });
    if (resp.getResponseCode() >= 300) throw new Error("Supabase fetch failed: " + resp.getContentText());
    return JSON.parse(resp.getContentText());
  };

  const sbRpc = function (fn, payload) {
    const resp = UrlFetchApp.fetch(SUPABASE_URL + "/rest/v1/rpc/" + fn, {
      method: "post",
      contentType: "application/json",
      headers: { apikey: SUPABASE_KEY },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
    if (resp.getResponseCode() >= 300) throw new Error("Supabase RPC failed (" + fn + "): " + resp.getContentText());
    return JSON.parse(resp.getContentText());
  };

  // Clear sheets before fresh import
  Object.keys(SCHEMAS).forEach(function (name) {
    const sh = ss.getSheetByName(name);
    if (sh.getLastRow() > 1) sh.deleteRows(2, sh.getLastRow() - 1);
  });

  // 1. Settings
  const settings = sbGet("settings", "select=key,value");
  settings.forEach(function (r) { appendRowObj_("settings", r); });

  // 2. People + Copy every photo from Supabase Storage into Google Drive!
  const people = sbGet("people", "select=*&order=id.asc");
  let copiedPhotos = 0;
  people.forEach(function (p) {
    let newPhotoUrl = String(p.photo_url || "");
    if (newPhotoUrl && newPhotoUrl.indexOf("supabase.co") !== -1) {
      try {
        const imgResp = UrlFetchApp.fetch(newPhotoUrl, { muteHttpExceptions: true });
        if (imgResp.getResponseCode() === 200) {
          const blob = imgResp.getBlob().setName("person-" + p.id + ".jpg");
          const file = folder.createFile(blob);
          file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
          newPhotoUrl = "https://lh3.googleusercontent.com/d/" + file.getId() + "=w1600";
          copiedPhotos++;
        }
      } catch (err) {
        Logger.log("Could not copy photo for " + p.full_name + ": " + err);
      }
    }
    p.photo_url = newPhotoUrl;
    appendRowObj_("people", p);
  });

  // 3. Relationships
  const rels = sbGet("relationships", "select=*&order=id.asc");
  rels.forEach(function (r) { appendRowObj_("relationships", r); });

  // 4. Tokens & Submissions (if MIGRATE_ADMIN_TOKEN is provided)
  if (MIGRATE_ADMIN_TOKEN && MIGRATE_ADMIN_TOKEN.trim()) {
    const tokRes = sbRpc("admin_list_tokens", { p_token: MIGRATE_ADMIN_TOKEN.trim() });
    (tokRes.tokens || []).forEach(function (t) { appendRowObj_("tokens", t); });

    const subRes = sbRpc("list_submissions", { p_token: MIGRATE_ADMIN_TOKEN.trim(), p_status: null });
    (subRes.submissions || []).forEach(function (s) {
      appendRowObj_("submissions", {
        id: s.id,
        token_id: s.token_id,
        submitter_label: s.submitter_label,
        action: s.action,
        target_person_id: s.target_person_id,
        payload_json: JSON.stringify(s.payload || {}),
        status: s.status,
        admin_note: s.admin_note,
        created_at: s.created_at,
        reviewed_at: s.reviewed_at,
      });
    });
  } else {
    // Fallback default admin token if MIGRATE_ADMIN_TOKEN was left blank
    appendRowObj_("tokens", {
      id: 1,
      token_code: "ADMIN-FAMILY-2026",
      label: "Family Admin",
      role: "admin",
      is_active: true,
      created_at: nowIso_(),
      last_used_at: "",
    });
  }

  Logger.log(
    "Migration complete! Sheet URL: " + ss.getUrl() +
    " | People: " + people.length +
    " | Relationships: " + rels.length +
    " | Photos copied to Google Drive: " + copiedPhotos
  );
}
