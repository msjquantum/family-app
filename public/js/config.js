/**
 * Deployment configuration.
 *
 * Backend priority:
 * 1. Google Sheets + Google Drive (Apps Script Web App): set `googleScriptUrl` to your deployed `/exec` URL.
 * 2. Supabase: used when `googleScriptUrl` is empty and `supabaseUrl` + `supabaseAnonKey` are set.
 * 3. Local Python server (`server.py`): used when all fields are empty.
 */
window.FAMILY_CONFIG = {
  googleScriptUrl: "",
  supabaseUrl: "https://lyrktjvpnaynrrcrvcaj.supabase.co",
  supabaseAnonKey: "sb_publishable_4NidsUHeDXldf2wXg0gnVw_vdLE_CfJ",
};
