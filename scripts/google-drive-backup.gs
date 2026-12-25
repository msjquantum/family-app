/**
 * Automated 3-Day Backup: Supabase Family Archive -> Google Drive & Google Docs
 *
 * Setup (takes ~2 minutes):
 * 1. Go to https://script.google.com -> New project -> name it "Family Archive Backup"
 * 2. Paste this entire file into Code.gs and click Save.
 * 3. Click "Run" once (select `backupFamilyArchive`) and approve Drive/Docs permissions.
 * 4. Click the clock icon (Triggers) on the left -> "+ Add Trigger":
 *      - Function: backupFamilyArchive
 *      - Event source: Time-driven
 *      - Type: Day timer (or Hour timer -> Every 24 hours / Every 3 days via Week/Day trigger)
 *        Note: Google Apps Script Day timer runs daily; the script below automatically
 *        checks if 3 days have passed (or you can let it run daily—both keep Supabase active!).
 */

const SUPABASE_URL = "https://lyrktjvpnaynrrcrvcaj.supabase.co";
const SUPABASE_KEY = "sb_publishable_4NidsUHeDXldf2wXg0gnVw_vdLE_CfJ";
const DRIVE_FOLDER_NAME = "Family Archive Backups";
const DOC_TITLE = "Family Archive — Readable Backup";
const BACKUP_INTERVAL_DAYS = 3;

function backupFamilyArchive(forceRun) {
  const props = PropertiesService.getScriptProperties();
  const lastRunStr = props.getProperty("LAST_BACKUP_MS");
  const nowMs = Date.now();

  // If triggered daily, only run once every BACKUP_INTERVAL_DAYS (unless forced manually)
  if (!forceRun && lastRunStr) {
    const daysSince = (nowMs - Number(lastRunStr)) / (1000 * 60 * 60 * 24);
    if (daysSince < BACKUP_INTERVAL_DAYS - 0.1) {
      Logger.log("Skipping backup; last run was " + daysSince.toFixed(1) + " days ago.");
      return;
    }
  }

  // 1. Fetch live data from Supabase (this also keeps the free Supabase project active!)
  const settingsRows = fetchSupabaseTable_("settings", "select=key,value");
  const people = fetchSupabaseTable_("people", "select=*&order=id.asc");
  const relationships = fetchSupabaseTable_("relationships", "select=*&order=id.asc");

  const settings = {};
  settingsRows.forEach(function (r) {
    settings[r.key] = r.value;
  });

  const snapshot = {
    backed_up_at: new Date().toISOString(),
    settings: settings,
    people: people,
    relationships: relationships,
  };

  // 2. Get or create the backup folder in Google Drive
  const folder = getOrCreateFolder_(DRIVE_FOLDER_NAME);

  // 3. Save JSON backup & GEDCOM backup
  upsertDriveFile_(
    folder,
    "family-tree-latest.json",
    JSON.stringify(snapshot, null, 2),
    MimeType.PLAIN_TEXT
  );
  upsertDriveFile_(
    folder,
    "family-tree-latest.ged",
    buildGedcom_(snapshot),
    MimeType.PLAIN_TEXT
  );

  // 4. Update the human-readable Google Doc
  updateReadableGoogleDoc_(folder, snapshot);

  props.setProperty("LAST_BACKUP_MS", String(nowMs));
  Logger.log("Backup complete: " + people.length + " people, " + relationships.length + " relationships.");
}

/** Run this manually anytime to force an immediate backup. */
function runBackupNow() {
  backupFamilyArchive(true);
}

function fetchSupabaseTable_(table, query) {
  const url = SUPABASE_URL + "/rest/v1/" + table + "?" + query;
  const resp = UrlFetchApp.fetch(url, {
    method: "get",
    headers: {
      apikey: SUPABASE_KEY,
    },
    muteHttpExceptions: true,
  });
  if (resp.getResponseCode() >= 300) {
    throw new Error("Supabase fetch failed (" + table + "): " + resp.getContentText());
  }
  return JSON.parse(resp.getContentText());
}

function getOrCreateFolder_(name) {
  const it = DriveApp.getFoldersByName(name);
  if (it.hasNext()) return it.next();
  return DriveApp.createFolder(name);
}

function upsertDriveFile_(folder, filename, content, mimeType) {
  const it = folder.getFilesByName(filename);
  if (it.hasNext()) {
    const file = it.next();
    file.setContent(content);
    return file;
  }
  return folder.createFile(filename, content, mimeType);
}

function updateReadableGoogleDoc_(folder, snapshot) {
  const it = folder.getFilesByName(DOC_TITLE);
  let doc;
  if (it.hasNext()) {
    doc = DocumentApp.openById(it.next().getId());
  } else {
    doc = DocumentApp.create(DOC_TITLE);
    const file = DriveApp.getFileById(doc.getId());
    file.moveTo(folder);
  }

  const body = doc.getBody();
  body.clear();

  const title = (snapshot.settings && snapshot.settings.site_title) || "Our Family Archive";
  body.appendParagraph(title).setHeading(DocumentApp.ParagraphHeading.TITLE);
  body.appendParagraph(
    "Last automatic backup: " + new Date().toUTCString() +
    "  |  Members: " + snapshot.people.length +
    "  |  Relationships: " + snapshot.relationships.length
  );

  const byId = {};
  snapshot.people.forEach(function (p) { byId[p.id] = p; });

  const parentsOf = {};
  const spousesOf = {};
  const childrenOf = {};
  snapshot.relationships.forEach(function (r) {
    if (r.type === "parent_child") {
      parentsOf[r.person2_id] = (parentsOf[r.person2_id] || []).concat(r.person1_id);
      childrenOf[r.person1_id] = (childrenOf[r.person1_id] || []).concat(r.person2_id);
    } else if (r.type === "spouse") {
      spousesOf[r.person1_id] = (spousesOf[r.person1_id] || []).concat(r.person2_id);
      spousesOf[r.person2_id] = (spousesOf[r.person2_id] || []).concat(r.person1_id);
    }
  });

  function names(ids) {
    return (ids || [])
      .map(function (id) { return byId[id] ? byId[id].full_name : ""; })
      .filter(Boolean)
      .join(", ");
  }

  snapshot.people.forEach(function (p) {
    body.appendParagraph(p.full_name).setHeading(DocumentApp.ParagraphHeading.HEADING2);
    const meta = [];
    if (p.maiden_name) meta.push("Maiden name: " + p.maiden_name);
    if (p.birth_year || p.death_year) {
      meta.push("Years: " + (p.birth_year || "?") + " – " + (p.death_year || (p.is_living ? "Living" : "?")));
    } else if (p.is_living) {
      meta.push("Status: Living");
    }
    if (p.marriage_date) meta.push("Married: " + p.marriage_date);
    if (p.birthplace) meta.push("Birthplace: " + p.birthplace);
    if (p.branch) meta.push("Branch: " + p.branch);
    if (meta.length) body.appendParagraph(meta.join("  •  "));

    const par = names(parentsOf[p.id]);
    const sp = names(spousesOf[p.id]);
    const ch = names(childrenOf[p.id]);
    if (par) body.appendParagraph("Parents: " + par);
    if (sp) body.appendParagraph("Spouse / Partner: " + sp);
    if (ch) body.appendParagraph("Children: " + ch);
    if (p.bio) body.appendParagraph("Notes: " + p.bio);
    if (p.photo_url) body.appendParagraph("Photo URL: " + p.photo_url);
  });

  doc.saveAndClose();
}

function buildGedcom_(tree) {
  const people = tree.people || [];
  const rels = tree.relationships || [];
  const lines = [
    "0 HEAD",
    "1 SOUR FamilyArchiveBackup",
    "2 NAME " + (((tree.settings && tree.settings.site_title) || "Our Family Archive").replace(/\r?\n/g, " ")),
    "1 GEDC",
    "2 VERS 5.5.1",
    "2 FORM LINEAGE-LINKED",
    "1 CHAR UTF-8",
  ];
  people.forEach(function (p) {
    const parts = (p.full_name || "Unknown").trim().split(/\s+/);
    const surname = (p.maiden_name || parts[parts.length - 1] || "Unknown").trim();
    const given = parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0];
    lines.push("0 @I" + p.id + "@ INDI");
    lines.push("1 NAME " + given + " /" + surname + "/");
    if (p.gender === "male") lines.push("1 SEX M");
    else if (p.gender === "female") lines.push("1 SEX F");
    if (p.birth_year || p.birthplace) {
      lines.push("1 BIRT");
      if (p.birth_year) lines.push("2 DATE " + p.birth_year);
      if (p.birthplace) lines.push("2 PLAC " + p.birthplace);
    }
    if (p.death_year) {
      lines.push("1 DEAT");
      lines.push("2 DATE " + p.death_year);
    }
    if (p.bio) lines.push("1 NOTE " + p.bio.replace(/\r?\n/g, " "));
  });
  lines.push("0 TRLR");
  return lines.join("\n") + "\n";
}
