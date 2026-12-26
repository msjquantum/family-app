/**
 * Main Application Controller for Our Family Archive PWA.
 */
(() => {
  const state = {
    settings: {},
    people: [],
    relationships: [],
    session: { authenticated: false, role: "viewer", label: "Guest" },
    deferredInstallPrompt: null,
    formMode: "suggest-add",
    editingPersonId: null,
    isUploadingPhoto: false,
    isSubmittingForm: false,
    photoRemoved: false,
    // 'default-father' (eldest patriarch's lineage), 'full' (everyone), or { personId, personName, side: 'father'|'mother' }
    lineageFilter: { mode: "default-father", side: "father" },
  };

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function initials(name) {
    return (name || "?")
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0] || "")
      .join("")
      .toUpperCase();
  }

  function formatLifespan(p) {
    if (p.birth_year && p.death_year) return `(${p.birth_year} – ${p.death_year})`;
    if (p.birth_year) return `(${p.birth_year} – )`;
    if (p.death_year) return `( – ${p.death_year})`;
    return "";
  }

  function showToast(msg, isError = false) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.style.background = isError ? "#B42318" : "#1E2923";
    el.classList.remove("hidden");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.add("hidden"), 3200);
  }

  function getPersonById(id) {
    return state.people.find((p) => p.id === id) || null;
  }

  function applySettings(settings) {
    state.settings = settings || {};
    const title = state.settings.site_title || "Our Family Archive";
    const subtitle = state.settings.site_subtitle || "";
    document.title = title;
    document.getElementById("site-title").textContent = title;
    document.getElementById("site-subtitle").textContent = subtitle;
    document.getElementById("s-title").value = title;
    document.getElementById("s-subtitle").value = subtitle;
  }

  function updatePendingBadge(count) {
    const badge = document.getElementById("pending-badge");
    if (count > 0) {
      badge.textContent = String(count);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }

  function switchView(viewName) {
    document.querySelectorAll(".view-panel").forEach((panel) => {
      panel.classList.toggle("active", panel.id === `view-${viewName}`);
    });
    const dirBtn = document.getElementById("directory-toggle-btn");
    if (dirBtn) {
      const isDir = viewName === "directory";
      dirBtn.classList.toggle("active-dock", isDir);
      dirBtn.title = isDir ? "Back to Family Tree" : "Directory (list view)";
    }
    const adminBtn = document.getElementById("tab-admin");
    if (adminBtn) {
      adminBtn.classList.toggle("btn-primary", viewName === "admin");
      adminBtn.classList.toggle("btn-outline", viewName !== "admin");
    }
    // Show tree-specific dock controls only on the Family Tree view
    document.querySelectorAll(".tree-only-ctrl").forEach((el) => {
      el.classList.toggle("hidden", viewName !== "tree");
    });

    if (viewName === "tree") {
      requestAnimationFrame(() => window.FamilyTreeView.fitToView());
    } else if (viewName === "contribute") {
      loadMySubmissions();
    } else if (viewName === "admin") {
      window.FamilyAdmin.loadQueue();
    }
  }

  // ------------------------------------------------------------------
  // Session & Magic Link Auth
  // ------------------------------------------------------------------
  async function handleMagicLink() {
    const params = new URLSearchParams(window.location.search);
    const urlToken = params.get("token");
    if (!urlToken) return;

    // Remove token from address bar so sharing the URL won't leak it
    const cleanUrl = window.location.pathname + window.location.hash;
    window.history.replaceState({}, document.title, cleanUrl);

    try {
      const res = await window.FamilyAPI.verifyToken(urlToken);
      window.FamilyAPI.setToken(urlToken);
      state.session = res;
      showToast(`Signed in as ${res.label}`);
    } catch {
      showToast("Invite link token is invalid or revoked", true);
    }
  }

  async function refreshSession() {
    try {
      state.session = await window.FamilyAPI.getSession();
    } catch {
      state.session = { authenticated: false, role: "viewer", label: "Guest" };
    }
    renderSessionUI();
  }

  function canDirectEdit() {
    return state.session.authenticated && (state.session.role === "admin" || state.session.role === "owner");
  }

  function canSuggest() {
    return state.session.authenticated && state.session.role !== "viewer";
  }

  function computeBranchScope(anchorId, people, relationships) {
    const idNum = Number(anchorId);
    const byId = new Set((people || []).map((p) => Number(p.id)));
    if (!idNum || !byId.has(idNum)) {
      return { anchorId: idNum, allowedIds: new Set(), descendantsAndSelf: new Set() };
    }
    const parentsOf = new Map();
    const childrenOf = new Map();
    const spousesOf = new Map();
    for (const p of people) {
      const pid = Number(p.id);
      parentsOf.set(pid, []);
      childrenOf.set(pid, []);
      spousesOf.set(pid, []);
    }
    for (const r of relationships || []) {
      const p1 = Number(r.person1_id);
      const p2 = Number(r.person2_id);
      if (!byId.has(p1) || !byId.has(p2)) continue;
      if (r.type === "parent_child") {
        parentsOf.get(p2).push(p1);
        childrenOf.get(p1).push(p2);
      } else if (r.type === "spouse") {
        spousesOf.get(p1).push(p2);
        spousesOf.get(p2).push(p1);
      }
    }

    // 1. Anchor + all descendants below it
    const descendantsAndSelf = new Set([idNum]);
    const downQ = [idNum];
    while (downQ.length) {
      const cur = downQ.shift();
      for (const cid of childrenOf.get(cur) || []) {
        if (!descendantsAndSelf.has(cid)) {
          descendantsAndSelf.add(cid);
          downQ.push(cid);
        }
      }
    }
    // Add direct spouses of anchor & descendants
    const descBase = Array.from(descendantsAndSelf);
    for (const pid of descBase) {
      for (const sid of spousesOf.get(pid) || []) {
        descendantsAndSelf.add(sid);
      }
    }

    // 2. All ancestors above anchor (never walk down from ancestors -> excludes parallel branches)
    const ancestors = new Set();
    const upQ = [idNum];
    const visitedUp = new Set([idNum]);
    while (upQ.length) {
      const cur = upQ.shift();
      for (const pid of parentsOf.get(cur) || []) {
        if (!visitedUp.has(pid)) {
          visitedUp.add(pid);
          ancestors.add(pid);
          upQ.push(pid);
        }
      }
    }
    const ancBase = Array.from(ancestors);
    for (const pid of ancBase) {
      for (const sid of spousesOf.get(pid) || []) {
        ancestors.add(sid);
      }
    }

    const allowedIds = new Set([...descendantsAndSelf, ...ancestors]);
    return { anchorId: idNum, allowedIds, descendantsAndSelf };
  }

  function getActiveBranchScope() {
    if (
      !state.session.authenticated ||
      state.session.role === "admin" ||
      !state.session.scope_person_id
    ) {
      return null;
    }
    return computeBranchScope(
      Number(state.session.scope_person_id),
      state.people,
      state.relationships
    );
  }

  function isPersonInScope(personId) {
    const scope = getActiveBranchScope();
    if (!scope) return true;
    return scope.allowedIds.has(Number(personId));
  }

  function formatSessionLabelText() {
    const base = state.session.label || "";
    if (
      state.session.authenticated &&
      state.session.role !== "admin" &&
      state.session.scope_person_id
    ) {
      const anchor = getPersonById(Number(state.session.scope_person_id));
      const anchorName = anchor ? anchor.full_name : `#${state.session.scope_person_id}`;
      return `${base} · Branch: ${anchorName}`;
    }
    return base;
  }

  function renderSessionUI() {
    const authBtn = document.getElementById("auth-btn");
    const sessionPill = document.getElementById("session-pill");
    const roleBadge = document.getElementById("session-role-badge");
    const sessionLabel = document.getElementById("session-label");
    const tabAdmin = document.getElementById("tab-admin");
    const fab = document.getElementById("fab-add-btn");

    const roleNames = { viewer: "Full Viewer", contributor: "Contributor", owner: "Full Owner", admin: "Admin" };

    if (state.session.authenticated) {
      authBtn.classList.add("hidden");
      sessionPill.classList.remove("hidden");
      roleBadge.textContent = roleNames[state.session.role] || state.session.role;
      roleBadge.className = `role-badge ${state.session.role}`;
      sessionLabel.textContent = formatSessionLabelText();

      if (state.session.role === "admin") {
        tabAdmin.classList.remove("hidden");
      } else {
        tabAdmin.classList.add("hidden");
      }

      if (canSuggest()) {
        fab.classList.remove("hidden");
        fab.textContent = canDirectEdit() ? "+ Add Member" : "+ Suggest Member";
      } else {
        fab.classList.add("hidden");
      }
    } else {
      authBtn.classList.remove("hidden");
      sessionPill.classList.add("hidden");
      tabAdmin.classList.add("hidden");
      fab.classList.add("hidden");
    }
  }

  // ------------------------------------------------------------------
  // Tree, Directory & Search Rendering
  // ------------------------------------------------------------------
  function treeCacheKey() {
    if (!state.session.authenticated) return "family_archive_tree_cache_v3_public";
    if (state.session.role !== "admin" && state.session.scope_person_id) {
      return `family_archive_tree_cache_v3_scope_${state.session.scope_person_id}`;
    }
    return "family_archive_tree_cache_v3_full";
  }

  function maskFirstName(name) {
    const trimmed = String(name || "").trim();
    if (!trimmed) return "";
    const parts = trimmed.split(/\s+/);
    const first = parts[0];
    // Idempotent if already masked like "M."
    const maskedFirst = /^[A-Za-z]\.$/.test(first) ? first : `${first.charAt(0).toUpperCase()}.`;
    if (parts.length === 1) return maskedFirst;
    return [maskedFirst, ...parts.slice(1)].join(" ");
  }

  function applyPublicPrivacy(data, allowedIds = null) {
    const people = data.people || [];
    const relationships = data.relationships || [];
    if (!people.length) return { settings: data.settings, people, relationships };

    const byId = new Set(people.map((p) => p.id));
    const gen = new Map();
    for (const p of people) gen.set(p.id, 0);

    for (let iter = 0; iter < people.length + 2; iter++) {
      let changed = false;
      for (const r of relationships) {
        if (!byId.has(r.person1_id) || !byId.has(r.person2_id)) continue;
        if (r.type === "parent_child") {
          const g1 = gen.get(r.person1_id);
          const g2 = gen.get(r.person2_id);
          if (g2 < g1 + 1) {
            gen.set(r.person2_id, g1 + 1);
            changed = true;
          }
        } else if (r.type === "spouse") {
          const g1 = gen.get(r.person1_id);
          const g2 = gen.get(r.person2_id);
          const m = Math.max(g1, g2);
          if (g1 !== m) {
            gen.set(r.person1_id, m);
            changed = true;
          }
          if (g2 !== m) {
            gen.set(r.person2_id, m);
            changed = true;
          }
        }
      }
      if (!changed) break;
    }

    const maxGen = Math.max(0, ...Array.from(gen.values()));
    const redactedPeople = people.map((p) => {
      if (allowedIds && allowedIds.has(Number(p.id))) {
        return { ...p };
      }
      const g = gen.get(p.id) ?? 0;
      const copy = { ...p };
      if (g >= maxGen - 3) {
        copy.full_name = maskFirstName(copy.full_name);
        copy.birth_year = "";
      }
      if (g >= maxGen - 2) {
        copy.photo_url = "";
      }
      return copy;
    });

    return {
      settings: data.settings,
      people: redactedPeople,
      relationships,
    };
  }

  function buildGraphMaps() {
    const byId = new Map(state.people.map((p) => [p.id, p]));
    const parentsOf = new Map();
    const childrenOf = new Map();
    const spousesOf = new Map();

    for (const p of state.people) {
      parentsOf.set(p.id, []);
      childrenOf.set(p.id, []);
      spousesOf.set(p.id, []);
    }
    for (const r of state.relationships) {
      if (!byId.has(r.person1_id) || !byId.has(r.person2_id)) continue;
      if (r.type === "parent_child") {
        parentsOf.get(r.person2_id).push(r.person1_id);
        childrenOf.get(r.person1_id).push(r.person2_id);
      } else if (r.type === "spouse") {
        spousesOf.get(r.person1_id).push(r.person2_id);
        spousesOf.get(r.person2_id).push(r.person1_id);
      }
    }
    return { byId, parentsOf, childrenOf, spousesOf };
  }

  function findEldestPatriarch(graph) {
    const { byId, parentsOf, childrenOf, spousesOf } = graph;
    const roots = state.people.filter(
      (p) =>
        (parentsOf.get(p.id) || []).length === 0 &&
        (spousesOf.get(p.id) || []).every((sid) => (parentsOf.get(sid) || []).length === 0)
    );
    if (!roots.length) return state.people[0] || null;

    // Count descendants for each root so we pick the main founding patriarch
    const countDesc = (startId) => {
      const seen = new Set([startId]);
      const q = [startId];
      while (q.length) {
        const cur = q.shift();
        for (const cid of childrenOf.get(cur) || []) {
          if (!seen.has(cid)) {
            seen.add(cid);
            q.push(cid);
          }
        }
      }
      return seen.size;
    };

    const maleRoots = roots.filter((p) => (p.gender || "").toLowerCase() === "male");
    const pool = maleRoots.length ? maleRoots : roots;
    pool.sort((a, b) => {
      const da = countDesc(a.id);
      const db = countDesc(b.id);
      if (da !== db) return db - da;
      const ya = a.birth_year ? parseInt(a.birth_year, 10) : 9999;
      const yb = b.birth_year ? parseInt(b.birth_year, 10) : 9999;
      if (!isNaN(ya) && !isNaN(yb) && ya !== yb) return ya - yb;
      return a.id - b.id;
    });
    return pool[0] || null;
  }

  function getVisibleTreeSubset() {
    if (!state.lineageFilter || state.lineageFilter.mode === "full" || !state.people.length) {
      return { people: state.people, relationships: state.relationships };
    }

    const graph = buildGraphMaps();
    const { byId, parentsOf, childrenOf, spousesOf } = graph;

    // Default mode: Father's Side descending from the eldest patriarch across all generations
    if (state.lineageFilter.mode === "default-father") {
      const patriarch = findEldestPatriarch(graph);
      if (!patriarch) return { people: state.people, relationships: state.relationships };

      const included = new Set([patriarch.id]);
      const downQueue = [patriarch.id];
      while (downQueue.length) {
        const cur = downQueue.shift();
        for (const cid of childrenOf.get(cur) || []) {
          if (!included.has(cid)) {
            included.add(cid);
            downQueue.push(cid);
          }
        }
      }
      // Include spouses of everyone in the patriarch's lineage (without walking up in-laws' parents)
      const bloodline = Array.from(included);
      for (const pid of bloodline) {
        for (const sid of spousesOf.get(pid) || []) {
          included.add(sid);
        }
      }
      const filteredPeople = state.people.filter((p) => included.has(p.id));
      const filteredRels = state.relationships.filter(
        (r) => included.has(r.person1_id) && included.has(r.person2_id)
      );
      return {
        people: filteredPeople,
        relationships: filteredRels,
        anchorName: patriarch.full_name,
      };
    }

    // Individual person's Father's Side or Mother's Side
    const { personId, side } = state.lineageFilter;
    const pars = parentsOf.get(personId) || [];
    const father = pars.find((id) => (byId.get(id)?.gender || "").toLowerCase() === "male") || null;
    const mother = pars.find((id) => (byId.get(id)?.gender || "").toLowerCase() === "female") || null;
    const sideParentId = side === "father" ? father : mother;
    const otherParentId = side === "father" ? mother : father;

    if (!sideParentId) {
      return { people: state.people, relationships: state.relationships };
    }

    // 1. Walk UP from sideParentId following ONLY the paternal ancestor line (never pulling in wives' parents)
    const ancestors = new Set([sideParentId]);
    let curUp = sideParentId;
    while (curUp) {
      const curParents = parentsOf.get(curUp) || [];
      if (!curParents.length) break;
      const nextFather =
        curParents.find((id) => (byId.get(id)?.gender || "").toLowerCase() === "male") ||
        curParents[0];
      if (!nextFather || ancestors.has(nextFather)) break;
      ancestors.add(nextFather);
      curUp = nextFather;
    }

    // 2. Walk DOWN through all descendants of those ancestors + focused person
    const included = new Set(ancestors);
    included.add(personId);
    const downQueue = Array.from(ancestors);
    downQueue.push(personId);

    while (downQueue.length) {
      const cur = downQueue.shift();
      for (const cid of childrenOf.get(cur) || []) {
        if (!included.has(cid)) {
          included.add(cid);
          downQueue.push(cid);
        }
      }
    }

    // 3. Add direct spouses of included bloodline members (do NOT walk up their other parents/siblings)
    const bloodlineSnapshot = Array.from(included);
    for (const pid of bloodlineSnapshot) {
      for (const sid of spousesOf.get(pid) || []) {
        included.add(sid);
      }
    }

    const filteredPeople = state.people.filter((p) => included.has(p.id));
    const filteredRels = state.relationships.filter((r) => {
      if (!included.has(r.person1_id) || !included.has(r.person2_id)) return false;
      if (otherParentId && r.type === "parent_child" && r.person2_id === otherParentId) {
        return false;
      }
      return true;
    });

    return { people: filteredPeople, relationships: filteredRels };
  }

  function updateSideToggleButton(flashLabel = false) {
    const btn = document.getElementById("side-toggle-btn");
    if (!btn) return;
    const labelEl = btn.querySelector(".side-toggle-label");
    const f = state.lineageFilter;
    const isMother = Boolean(f && f.side === "mother");

    btn.classList.toggle("is-mother", isMother);
    btn.title = isMother ? "Showing Mother's Side (tap for Father's Side)" : "Showing Father's Side (tap for Mother's Side)";
    if (labelEl) {
      labelEl.textContent = isMother ? "Mother's Side" : "Father's Side";
    }
    if (flashLabel) {
      btn.classList.add("expanded");
      clearTimeout(updateSideToggleButton._timer);
      updateSideToggleButton._timer = setTimeout(() => {
        btn.classList.remove("expanded");
      }, 2200);
    }
  }

  function toggleFatherMotherSide() {
    const f = state.lineageFilter;
    // If focused on a specific person, flip between their Father's Side and Mother's Side
    if (f && f.personId) {
      const nextSide = f.side === "father" ? "mother" : "father";
      const { parents } = getRelatives(f.personId);
      const hasTarget = parents.some(
        (par) => (par.gender || "").toLowerCase() === (nextSide === "father" ? "male" : "female")
      );
      if (!hasTarget) {
        showToast(
          `${nextSide === "father" ? "Father" : "Mother"} is not recorded for ${f.personName} yet`,
          true
        );
        return;
      }
      applyLineageFilter(f.personId, nextSide);
      updateSideToggleButton(true);
      return;
    }

    // If currently in default-father or full mode, find a person with a mother recorded (prefer one whose mother has parents)
    if (!f || f.side !== "mother") {
      const graph = buildGraphMaps();
      const candidates = state.people.filter((p) => {
        const pars = graph.parentsOf.get(p.id) || [];
        return pars.some((id) => (graph.byId.get(id)?.gender || "").toLowerCase() === "female");
      });
      if (!candidates.length) {
        showToast("No mother relationship recorded in the tree yet", true);
        return;
      }
      // Prefer a candidate whose mother has parents (a maternal tree to explore)
      candidates.sort((a, b) => {
        const momA = (graph.parentsOf.get(a.id) || []).find((id) => (graph.byId.get(id)?.gender || "").toLowerCase() === "female");
        const momB = (graph.parentsOf.get(b.id) || []).find((id) => (graph.byId.get(id)?.gender || "").toLowerCase() === "female");
        const hasParA = momA ? (graph.parentsOf.get(momA) || []).length : 0;
        const hasParB = momB ? (graph.parentsOf.get(momB) || []).length : 0;
        if (hasParA !== hasParB) return hasParB - hasParA;
        return a.id - b.id;
      });
      applyLineageFilter(candidates[0].id, "mother");
      updateSideToggleButton(true);
    } else {
      state.lineageFilter = { mode: "default-father", side: "father" };
      const subset = getVisibleTreeSubset();
      window.FamilyTreeView.render(subset.people, subset.relationships);
      updateLineageBanner(subset.people.length, subset.anchorName);
      updateSideToggleButton(true);
      window.FamilyTreeView.fitToView();
    }
  }

  function updateLineageBanner(visibleCount, anchorName = "") {
    const banner = document.getElementById("lineage-banner");
    const textEl = document.getElementById("lineage-banner-text");
    updateSideToggleButton();

    if (!state.lineageFilter || state.lineageFilter.mode === "full") {
      banner.classList.add("hidden");
      return;
    }
    if (state.lineageFilter.mode === "default-father") {
      // Only show banner in default mode if there are hidden maternal-side members
      if (visibleCount >= state.people.length) {
        banner.classList.add("hidden");
        return;
      }
      textEl.textContent = `Father's Side — ${anchorName || "Eldest Lineage"} (${visibleCount})`;
      banner.classList.remove("hidden");
      return;
    }
    const sideLabel = state.lineageFilter.side === "father" ? "Father's Side" : "Mother's Side";
    textEl.textContent = `${sideLabel} of ${state.lineageFilter.personName} (${visibleCount})`;
    banner.classList.remove("hidden");
  }

  function applyLineageFilter(personId, side) {
    const p = getPersonById(personId);
    if (!p) return;
    state.lineageFilter = { mode: "person", personId: p.id, personName: p.full_name, side };
    closeProfile();
    switchView("tree");
    const subset = getVisibleTreeSubset();
    window.FamilyTreeView.render(subset.people, subset.relationships);
    updateLineageBanner(subset.people.length);
    window.FamilyTreeView.fitToView();
    window.FamilyTreeView.focusPerson(p.id);
  }

  function clearLineageFilter() {
    state.lineageFilter = { mode: "full", side: "father" };
    updateLineageBanner(state.people.length);
    window.FamilyTreeView.render(state.people, state.relationships);
    window.FamilyTreeView.fitToView();
  }

  function applyTreeData(data, shouldFit = false) {
    let effective = data;
    if (!state.session.authenticated) {
      effective = applyPublicPrivacy(data, null);
    } else if (state.session.role !== "admin" && state.session.scope_person_id) {
      const scope = computeBranchScope(
        Number(state.session.scope_person_id),
        data.people || [],
        data.relationships || []
      );
      effective = applyPublicPrivacy(data, scope.allowedIds);
    }
    state.people = effective.people || [];
    state.relationships = effective.relationships || [];
    applySettings(effective.settings);

    const memberCountEl = document.getElementById("member-count");
    if (memberCountEl) memberCountEl.textContent = String(state.people.length);
    const subset = getVisibleTreeSubset();
    window.FamilyTreeView.render(subset.people, subset.relationships);
    updateLineageBanner(subset.people.length, subset.anchorName);
    if (shouldFit) {
      window.FamilyTreeView.fitToView();
    }
    renderDirectory();
    populateRelativeSelects();
    renderSessionUI();
    if (window.FamilyAdmin && window.FamilyAdmin.populateTokenScopeSelect) {
      window.FamilyAdmin.populateTokenScopeSelect();
    }
  }

  function loadCachedTree() {
    try {
      const raw = localStorage.getItem(treeCacheKey());
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.people)) {
        applyTreeData(parsed, true);
        return true;
      }
    } catch {
      // Ignore invalid cache
    }
    return false;
  }

  async function refreshAll(fitAfter = false) {
    const data = await window.FamilyAPI.getTree();
    try {
      localStorage.setItem(treeCacheKey(), JSON.stringify(data));
    } catch {
      // Ignore quota errors
    }
    applyTreeData(data, fitAfter);

    // Load submissions in background without blocking tree render
    if (state.session.authenticated && state.session.role === "admin") {
      window.FamilyAdmin.loadQueue().catch(() => {});
    } else if (canSuggest()) {
      loadMySubmissions().catch(() => {});
    }
  }

  function renderDirectory() {
    const branchFilter = document.getElementById("branch-filter");
    const selectedBranch = branchFilter.value;
    const branches = Array.from(
      new Set(state.people.map((p) => p.branch).filter(Boolean))
    ).sort();

    branchFilter.innerHTML =
      `<option value="">All Branches</option>` +
      branches
        .map(
          (b) =>
            `<option value="${escapeHtml(b)}" ${b === selectedBranch ? "selected" : ""}>${escapeHtml(b)}</option>`
        )
        .join("");

    const filtered = selectedBranch
      ? state.people.filter((p) => p.branch === selectedBranch)
      : state.people;

    const grid = document.getElementById("directory-grid");
    if (!filtered.length) {
      grid.innerHTML = `<div class="muted">No family members recorded yet.</div>`;
      return;
    }

    grid.innerHTML = filtered
      .map((p) => {
        const avatarHtml = p.photo_url
          ? `<img src="${escapeHtml(p.photo_url)}" alt="" loading="lazy" />`
          : escapeHtml(initials(p.full_name));
        const dates = formatLifespan(p);
        return `
          <div class="dir-card" data-person-id="${p.id}">
            <div class="avatar">${avatarHtml}</div>
            <div class="card-info">
              <div class="card-name">${escapeHtml(p.full_name)}</div>
              ${dates ? `<div class="card-dates">${escapeHtml(dates)}</div>` : ""}
              <div class="card-place">${escapeHtml([p.birthplace, p.branch].filter(Boolean).join(" • "))}</div>
            </div>
          </div>
        `;
      })
      .join("");

    grid.querySelectorAll(".dir-card").forEach((card) => {
      card.addEventListener("click", () => openProfile(Number(card.dataset.personId)));
    });
  }

  function setupSearch() {
    const popover = document.getElementById("search-popover");
    const toggleBtn = document.getElementById("search-toggle-btn");
    const closeBtn = document.getElementById("close-search-btn");
    const input = document.getElementById("search-input");
    const dropdown = document.getElementById("search-results");

    function closeSearch() {
      popover.classList.add("hidden");
      dropdown.classList.add("hidden");
      toggleBtn.classList.remove("active-dock");
    }

    toggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = popover.classList.contains("hidden");
      if (willOpen) {
        popover.classList.remove("hidden");
        toggleBtn.classList.add("active-dock");
        input.focus();
      } else {
        closeSearch();
      }
    });

    closeBtn.addEventListener("click", closeSearch);

    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      if (!q) {
        dropdown.classList.add("hidden");
        return;
      }
      const matches = state.people
        .filter((p) =>
          [p.full_name, p.maiden_name, p.birthplace, p.branch, p.birth_year]
            .join(" ")
            .toLowerCase()
            .includes(q)
        )
        .slice(0, 8);

      if (!matches.length) {
        dropdown.innerHTML = `<div class="search-item muted">No matching relatives</div>`;
      } else {
        dropdown.innerHTML = matches
          .map(
            (p) => `
            <div class="search-item" data-person-id="${p.id}">
              <span><strong>${escapeHtml(p.full_name)}</strong></span>
              <small>${escapeHtml([p.birth_year, p.birthplace].filter(Boolean).join(" · "))}</small>
            </div>
          `
          )
          .join("");
        dropdown.querySelectorAll(".search-item[data-person-id]").forEach((el) => {
          el.addEventListener("click", () => {
            const id = Number(el.dataset.personId);
            input.value = "";
            closeSearch();
            switchView("tree");
            window.FamilyTreeView.focusPerson(id);
            openProfile(id);
          });
        });
      }
      dropdown.classList.remove("hidden");
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest("#search-popover") && !e.target.closest("#search-toggle-btn")) {
        closeSearch();
      }
    });
  }

  // ------------------------------------------------------------------
  // Profile Drawer
  // ------------------------------------------------------------------
  function getRelatives(personId) {
    const parents = [];
    const children = [];
    const spouses = [];
    for (const r of state.relationships) {
      if (r.type === "parent_child") {
        if (r.person2_id === personId) {
          const p = getPersonById(r.person1_id);
          if (p) parents.push(p);
        } else if (r.person1_id === personId) {
          const p = getPersonById(r.person2_id);
          if (p) children.push(p);
        }
      } else if (r.type === "spouse") {
        if (r.person1_id === personId) {
          const p = getPersonById(r.person2_id);
          if (p) spouses.push(p);
        } else if (r.person2_id === personId) {
          const p = getPersonById(r.person1_id);
          if (p) spouses.push(p);
        }
      }
    }
    return { parents, children, spouses };
  }

  function openProfile(personId) {
    const p = getPersonById(personId);
    if (!p) return;
    const { parents, children, spouses } = getRelatives(personId);

    const avatarHtml = p.photo_url
      ? `<img src="${escapeHtml(p.photo_url)}" alt="" />`
      : escapeHtml(initials(p.full_name));

    const lifespan = formatLifespan(p);
    const chips = [
      lifespan,
      p.marriage_date ? `Married ${p.marriage_date}` : "",
      p.birthplace ? p.birthplace : "",
      p.branch ? p.branch : "",
    ]
      .filter(Boolean)
      .map((c) => `<span class="meta-chip">${escapeHtml(c)}</span>`)
      .join("");

    const renderRelGroup = (title, list) => {
      if (!list.length) return "";
      return `
        <div class="profile-section">
          <h4>${title}</h4>
          <div class="rel-chips">
            ${list
              .map(
                (rel) =>
                  `<button class="rel-chip" data-jump-id="${rel.id}">${escapeHtml(rel.full_name)}</button>`
              )
              .join("")}
          </div>
        </div>
      `;
    };

    let actionButtons = "";
    const inScope = isPersonInScope(personId);
    const isAdmin = state.session.authenticated && state.session.role === "admin";
    if (canSuggest() && inScope) {
      if (canDirectEdit()) {
        actionButtons = `
          <div class="profile-actions">
            <button class="btn btn-primary btn-sm" id="prof-edit-btn">Edit Profile</button>
            <button class="btn btn-outline btn-sm" id="prof-add-rel-btn">+ Add Relative</button>
            ${isAdmin ? `<button class="btn btn-outline btn-sm" id="prof-branch-token-btn">Branch Token</button>` : ""}
            <button class="btn btn-danger btn-sm" id="prof-delete-btn">Delete</button>
          </div>
        `;
      } else {
        actionButtons = `
          <div class="profile-actions">
            <button class="btn btn-primary btn-sm" id="prof-edit-btn">Suggest Edit</button>
            <button class="btn btn-outline btn-sm" id="prof-add-rel-btn">+ Suggest Relative</button>
          </div>
        `;
      }
    }

    let privacyHint = "";
    if (!state.session.authenticated) {
      privacyHint = `<div class="privacy-hint">Some details (full name, birth year, photo) are hidden publicly. Tap the key icon on the left to enter a View Token.</div>`;
    } else if (!inScope) {
      privacyHint = `<div class="privacy-hint">Outside your assigned branch scope — showing public details only.</div>`;
    }

    const hasFather = parents.some((par) => (par.gender || "").toLowerCase() === "male");
    const hasMother = parents.some((par) => (par.gender || "").toLowerCase() === "female");
    const lineageSection =
      hasFather || hasMother
        ? `
        <div class="profile-section">
          <h4>Focus Lineage</h4>
          <div class="lineage-btn-row">
            ${hasFather ? `<button class="btn btn-outline btn-sm" id="prof-lineage-father-btn">Lineage: Father's Side</button>` : ""}
            ${hasMother ? `<button class="btn btn-outline btn-sm" id="prof-lineage-mother-btn">Lineage: Mother's Side</button>` : ""}
          </div>
        </div>
      `
        : "";

    const content = document.getElementById("profile-content");
    content.innerHTML = `
      <div class="profile-hero">
        <div class="profile-avatar ${p.photo_url ? "clickable" : ""}" id="prof-avatar-trigger" ${p.photo_url ? 'title="Click to view full-screen photo"' : ""}>${avatarHtml}</div>
        ${p.photo_url ? `<div class="photo-tap-hint">Tap photo to expand</div>` : ""}
        <h2 class="profile-name">${escapeHtml(p.full_name)}</h2>
        ${p.maiden_name ? `<div class="profile-maiden">Surname before marriage: ${escapeHtml(p.maiden_name)}</div>` : ""}
        <div class="profile-meta">${chips}</div>
        ${p.bio ? `<div class="profile-bio">${escapeHtml(p.bio)}</div>` : ""}
      </div>
      ${renderRelGroup("Parents", parents)}
      ${renderRelGroup("Spouse / Partner", spouses)}
      ${renderRelGroup("Children", children)}
      ${lineageSection}
      ${privacyHint}
      ${actionButtons}
    `;

    if (p.photo_url) {
      const avatarTrigger = document.getElementById("prof-avatar-trigger");
      if (avatarTrigger) {
        avatarTrigger.addEventListener("click", () => openLightbox(p.photo_url, p.full_name, lifespan));
      }
    }

    content.querySelectorAll("[data-jump-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const jid = Number(btn.dataset.jumpId);
        window.FamilyTreeView.focusPerson(jid);
        openProfile(jid);
      });
    });

    const lineageFatherBtn = document.getElementById("prof-lineage-father-btn");
    if (lineageFatherBtn) {
      lineageFatherBtn.addEventListener("click", () => applyLineageFilter(p.id, "father"));
    }

    const lineageMotherBtn = document.getElementById("prof-lineage-mother-btn");
    if (lineageMotherBtn) {
      lineageMotherBtn.addEventListener("click", () => applyLineageFilter(p.id, "mother"));
    }

    const editBtn = document.getElementById("prof-edit-btn");
    if (editBtn) {
      editBtn.addEventListener("click", () => {
        closeProfile();
        openMemberForm({
          mode: canDirectEdit() ? "admin-edit" : "suggest-edit",
          person: p,
        });
      });
    }

    const addRelBtn = document.getElementById("prof-add-rel-btn");
    if (addRelBtn) {
      addRelBtn.addEventListener("click", () => {
        closeProfile();
        openMemberForm({
          mode: canDirectEdit() ? "admin-add" : "suggest-add",
          relatedPersonId: p.id,
        });
      });
    }

    const branchTokenBtn = document.getElementById("prof-branch-token-btn");
    if (branchTokenBtn) {
      branchTokenBtn.addEventListener("click", () => {
        closeProfile();
        switchView("admin");
        window.FamilyAdmin.openCreateTokenForPerson(p.id, p.full_name);
      });
    }

    const delBtn = document.getElementById("prof-delete-btn");
    if (delBtn) {
      delBtn.addEventListener("click", async () => {
        if (!window.confirm(`Remove ${p.full_name} from the family tree?`)) return;
        try {
          await window.FamilyAPI.deletePerson(p.id);
          closeProfile();
          showToast(`${p.full_name} removed`);
          await refreshAll();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }

    document.getElementById("profile-modal").classList.remove("hidden");
  }

  function closeProfile() {
    document.getElementById("profile-modal").classList.add("hidden");
  }

  function openLightbox(photoUrl, fullName, lifespan) {
    const lb = document.getElementById("photo-lightbox");
    document.getElementById("lightbox-img").src = photoUrl;
    document.getElementById("lightbox-img").alt = fullName || "";
    document.getElementById("lightbox-caption").textContent = [fullName, lifespan]
      .filter(Boolean)
      .join(" ");
    lb.classList.remove("hidden");
  }

  function closeLightbox() {
    const lb = document.getElementById("photo-lightbox");
    lb.classList.add("hidden");
    document.getElementById("lightbox-img").src = "";
  }

  // ------------------------------------------------------------------
  // Contributor & Admin Member Form
  // ------------------------------------------------------------------
  function buildGroupedPersonOptions({
    emptyLabel = "Select person…",
    selectedId = null,
    excludeId = null,
    allowedIds = null,
    prefix = "",
  } = {}) {
    const people = state.people || [];
    const relationships = state.relationships || [];
    const byId = new Map(people.map((p) => [Number(p.id), p]));
    const parentsOf = new Map();
    const spousesOf = new Map();
    const gen = new Map();

    for (const p of people) {
      const pid = Number(p.id);
      parentsOf.set(pid, []);
      spousesOf.set(pid, []);
      gen.set(pid, 0);
    }

    for (const r of relationships) {
      const p1 = Number(r.person1_id);
      const p2 = Number(r.person2_id);
      if (!byId.has(p1) || !byId.has(p2)) continue;
      if (r.type === "parent_child") {
        parentsOf.get(p2).push(p1);
      } else if (r.type === "spouse") {
        spousesOf.get(p1).push(p2);
        spousesOf.get(p2).push(p1);
      }
    }

    for (let iter = 0; iter < people.length + 2; iter++) {
      let changed = false;
      for (const r of relationships) {
        const p1 = Number(r.person1_id);
        const p2 = Number(r.person2_id);
        if (!byId.has(p1) || !byId.has(p2)) continue;
        if (r.type === "parent_child") {
          if (gen.get(p2) < gen.get(p1) + 1) {
            gen.set(p2, gen.get(p1) + 1);
            changed = true;
          }
        } else if (r.type === "spouse") {
          const m = Math.max(gen.get(p1), gen.get(p2));
          if (gen.get(p1) !== m) {
            gen.set(p1, m);
            changed = true;
          }
          if (gen.get(p2) !== m) {
            gen.set(p2, m);
            changed = true;
          }
        }
      }
      if (!changed) break;
    }

    function getDisambiguator(p) {
      const pid = Number(p.id);
      const g = (p.gender || "").toLowerCase();
      const pars = (parentsOf.get(pid) || []).map((id) => byId.get(id)).filter(Boolean);
      const father = pars.find((par) => (par.gender || "").toLowerCase() === "male");
      const primaryParent = father || pars[0] || null;
      const parts = [];
      let sortKey = "";

      if (primaryParent) {
        sortKey = primaryParent.full_name || "";
        const relPrefix = g === "male" ? "s/o" : g === "female" ? "d/o" : "c/o";
        parts.push(`${relPrefix} ${primaryParent.full_name}`);
      } else {
        const sp = (spousesOf.get(pid) || []).map((id) => byId.get(id)).find(Boolean);
        if (sp) {
          sortKey = sp.full_name || "";
          const spPrefix = g === "female" ? "w/o" : g === "male" ? "h/o" : "m.";
          parts.push(`${spPrefix} ${sp.full_name}`);
        }
      }
      if (p.birth_year) parts.push(p.birth_year);
      return { text: parts.length ? ` (${parts.join(", ")})` : "", sortKey };
    }

    const filtered = people.filter(
      (p) =>
        Number(p.id) !== Number(excludeId) &&
        (!allowedIds || allowedIds.has(Number(p.id)))
    );

    const groups = new Map();
    for (const p of filtered) {
      const g = gen.get(Number(p.id)) ?? 0;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push({ person: p, info: getDisambiguator(p) });
    }

    const genKeys = Array.from(groups.keys()).sort((a, b) => a - b);
    let html = `<option value="">${escapeHtml(emptyLabel)}</option>`;
    for (const g of genKeys) {
      const entries = groups.get(g);
      entries.sort(
        (a, b) =>
          a.info.sortKey.localeCompare(b.info.sortKey) ||
          String(a.person.full_name || "").localeCompare(String(b.person.full_name || ""))
      );
      html += `<optgroup label="Generation ${g + 1}">`;
      for (const { person: p, info } of entries) {
        const sel = Number(selectedId) === Number(p.id) ? "selected" : "";
        html += `<option value="${p.id}" ${sel}>${escapeHtml(prefix + p.full_name + info.text)}</option>`;
      }
      html += `</optgroup>`;
    }
    return html;
  }

  function populateRelativeSelects(excludeId = null) {
    const relPerson = document.getElementById("f-rel-person");
    const secondParent = document.getElementById("f-second-parent");
    const scope = getActiveBranchScope();
    const allowedIds = scope ? scope.allowedIds : null;
    relPerson.innerHTML = buildGroupedPersonOptions({
      emptyLabel: "Select existing relative…",
      excludeId,
      allowedIds,
    });
    secondParent.innerHTML = buildGroupedPersonOptions({
      emptyLabel: "None / Unknown",
      excludeId,
      allowedIds,
    });
  }

  function renderExistingConnections(personId, canUnlink) {
    const wrap = document.getElementById("existing-connections-wrap");
    const listEl = document.getElementById("existing-connections-list");
    if (!personId) {
      wrap.classList.add("hidden");
      listEl.innerHTML = "";
      return;
    }

    const items = [];
    for (const r of state.relationships) {
      if (r.type === "parent_child") {
        if (r.person2_id === personId) {
          const par = getPersonById(r.person1_id);
          if (par) items.push({ relId: r.id, label: `Parent: ${par.full_name}` });
        } else if (r.person1_id === personId) {
          const ch = getPersonById(r.person2_id);
          if (ch) items.push({ relId: r.id, label: `Child: ${ch.full_name}` });
        }
      } else if (r.type === "spouse") {
        if (r.person1_id === personId || r.person2_id === personId) {
          const sp = getPersonById(r.person1_id === personId ? r.person2_id : r.person1_id);
          if (sp) items.push({ relId: r.id, label: `Spouse: ${sp.full_name}` });
        }
      }
    }

    wrap.classList.remove("hidden");
    if (!items.length) {
      listEl.innerHTML = `<span class="muted">Not linked to anyone yet.</span>`;
      return;
    }

    listEl.innerHTML = items
      .map(
        (item) => `
        <span class="conn-chip">
          ${escapeHtml(item.label)}
          ${canUnlink ? `<button type="button" class="conn-remove-btn" data-rel-id="${item.relId}" title="Remove connection">×</button>` : ""}
        </span>
      `
      )
      .join("");

    if (canUnlink) {
      listEl.querySelectorAll(".conn-remove-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const relId = Number(btn.dataset.relId);
          try {
            await window.FamilyAPI.deleteRelationship(relId);
            showToast("Connection removed");
            await refreshAll();
            renderExistingConnections(personId, true);
          } catch (err) {
            showToast(err.message, true);
          }
        });
      });
    }
  }

  function openMemberForm({ mode = "suggest-add", person = null, relatedPersonId = null } = {}) {
    state.formMode = mode;
    state.editingPersonId = person ? Number(person.id) : null;
    state.photoRemoved = false;
    document.getElementById("form-mode").value = mode;
    document.getElementById("form-target-id").value = person ? String(person.id) : "";
    document.getElementById("form-photo-url").value = person ? person.photo_url || "" : "";
    document.getElementById("form-photo-file").value = "";

    const preview = document.getElementById("form-photo-preview");
    const removePhotoBtn = document.getElementById("form-remove-photo-btn");
    if (person && person.photo_url) {
      preview.innerHTML = `<img src="${escapeHtml(person.photo_url)}" alt="" />`;
      removePhotoBtn.classList.remove("hidden");
    } else {
      preview.innerHTML = `<span>No photo</span>`;
      removePhotoBtn.classList.add("hidden");
    }

    document.getElementById("f-full-name").value = person ? person.full_name : "";
    document.getElementById("f-maiden-name").value = person ? person.maiden_name || "" : "";
    document.getElementById("f-gender").value = person ? person.gender || "" : "";
    document.getElementById("f-branch").value = person ? person.branch || "" : "";
    document.getElementById("f-birth-year").value = person ? person.birth_year || "" : "";
    document.getElementById("f-death-year").value = person ? person.death_year || "" : "";
    document.getElementById("f-marriage-date").value = person ? person.marriage_date || "" : "";
    document.getElementById("f-is-living").checked = person ? Boolean(person.is_living) : true;
    document.getElementById("f-birthplace").value = person ? person.birthplace || "" : "";
    document.getElementById("f-bio").value = person ? person.bio || "" : "";

    const isEdit = mode === "suggest-edit" || mode === "admin-edit";
    const isAdmin = mode === "admin-add" || mode === "admin-edit";

    populateRelativeSelects(person ? person.id : null);
    document.getElementById("relationship-link-section").classList.remove("hidden");
    document.getElementById("link-section-heading").textContent = isEdit
      ? "Add a connection to the tree (optional)"
      : "How are they connected to the tree?";
    renderExistingConnections(isEdit && person ? person.id : null, mode === "admin-edit");

    const relTypeEl = document.getElementById("f-rel-type");
    const relPersonEl = document.getElementById("f-rel-person");
    const secondWrap = document.getElementById("second-parent-wrap");

    if (relatedPersonId && !isEdit) {
      relTypeEl.value = "son_of";
      document.getElementById("f-gender").value = "male";
      relPersonEl.disabled = false;
      relPersonEl.value = String(relatedPersonId);
      secondWrap.classList.remove("hidden");
      // Pre-select spouse as second parent if available
      const { spouses } = getRelatives(relatedPersonId);
      document.getElementById("f-second-parent").value = spouses.length ? String(spouses[0].id) : "";
    } else {
      relTypeEl.value = "";
      relPersonEl.disabled = true;
      relPersonEl.value = "";
      secondWrap.classList.add("hidden");
      document.getElementById("f-second-parent").value = "";
    }

    const titleEl = document.getElementById("contrib-form-title");
    const subEl = document.getElementById("contrib-form-subtitle");
    const submitBtn = document.getElementById("form-submit-btn");

    if (mode === "admin-add") {
      titleEl.textContent = "Add a Family Member (Direct)";
      subEl.textContent = "This member will be published immediately to the live tree.";
      submitBtn.textContent = "Publish to Tree";
    } else if (mode === "admin-edit") {
      titleEl.textContent = `Edit ${person.full_name}`;
      subEl.textContent = "Changes will be saved immediately to the live tree.";
      submitBtn.textContent = "Save Changes";
    } else if (mode === "suggest-edit") {
      titleEl.textContent = `Suggest Edit for ${person.full_name}`;
      subEl.textContent = "Your suggested update will be reviewed by the family admin before going live.";
      submitBtn.textContent = "Submit Edit for Approval";
    } else {
      titleEl.textContent = "Suggest a New Family Member";
      subEl.textContent = "Your submission will be reviewed by the family admin before appearing in the live tree.";
      submitBtn.textContent = "Submit for Approval";
    }

    switchView("contribute");
  }

  async function loadMySubmissions() {
    const container = document.getElementById("my-submissions-list");
    if (!state.session.authenticated) {
      container.innerHTML = "";
      return;
    }
    try {
      const res = await window.FamilyAPI.listSubmissions();
      const subs = res.submissions || [];
      if (!subs.length) {
        container.innerHTML = `<div class="muted">You haven't submitted any suggestions yet.</div>`;
        return;
      }
      container.innerHTML = subs
        .slice(0, 15)
        .map((s) => {
          const p = s.payload || {};
          return `
            <div class="submission-card">
              <div class="sub-top">
                <strong>${escapeHtml(p.full_name || "Profile Edit")}</strong>
                <span class="status-pill status-${s.status}">${s.status}</span>
              </div>
              <div class="muted" style="margin-top:4px;">
                ${s.action === "add_person" ? "New member suggestion" : "Edit suggestion"} · ${s.created_at.slice(0, 10)}
              </div>
              ${s.admin_note ? `<div class="muted" style="margin-top:6px;">Admin note: ${escapeHtml(s.admin_note)}</div>` : ""}
            </div>
          `;
        })
        .join("");
    } catch {
      container.innerHTML = "";
    }
  }

  // ------------------------------------------------------------------
  // Event Wiring & Bootstrap
  // ------------------------------------------------------------------
  function bindEvents() {
    // Brand click -> return to Family Tree
    document.getElementById("brand-home-btn").addEventListener("click", () => {
      state.editingPersonId = null;
      switchView("tree");
    });

    // Directory toggle button on left dock
    document.getElementById("directory-toggle-btn").addEventListener("click", () => {
      const isDir = document.getElementById("view-directory").classList.contains("active");
      state.editingPersonId = null;
      switchView(isDir ? "tree" : "directory");
    });

    // Admin button in top header
    document.getElementById("tab-admin").addEventListener("click", () => {
      const isAdmin = document.getElementById("view-admin").classList.contains("active");
      state.editingPersonId = null;
      switchView(isAdmin ? "tree" : "admin");
    });

    // FAB
    document.getElementById("fab-add-btn").addEventListener("click", () => {
      openMemberForm({
        mode: canDirectEdit() ? "admin-add" : "suggest-add",
      });
    });

    // Clear active lineage filter & single left-side Father/Mother toggle
    const clearLineageBtn = document.getElementById("clear-lineage-btn");
    if (clearLineageBtn) {
      clearLineageBtn.addEventListener("click", clearLineageFilter);
    }
    const sideToggleBtn = document.getElementById("side-toggle-btn");
    if (sideToggleBtn) {
      sideToggleBtn.addEventListener("click", toggleFatherMotherSide);
    }

    // Branch filter
    document.getElementById("branch-filter").addEventListener("change", renderDirectory);

    // Profile modal close
    document.getElementById("close-profile-btn").addEventListener("click", closeProfile);
    document.getElementById("profile-modal").addEventListener("click", (e) => {
      if (e.target.id === "profile-modal") closeProfile();
    });

    // Full-screen photo lightbox close
    document.getElementById("close-lightbox-btn").addEventListener("click", closeLightbox);
    document.getElementById("photo-lightbox").addEventListener("click", (e) => {
      if (e.target.id === "photo-lightbox") closeLightbox();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        const lb = document.getElementById("photo-lightbox");
        if (!lb.classList.contains("hidden")) {
          closeLightbox();
        }
      }
    });

    // Auth modal
    const authModal = document.getElementById("auth-modal");
    const authError = document.getElementById("auth-error");
    document.getElementById("auth-btn").addEventListener("click", () => {
      authError.classList.add("hidden");
      document.getElementById("auth-token-input").value = "";
      authModal.classList.remove("hidden");
      document.getElementById("auth-token-input").focus();
    });
    document.getElementById("close-auth-btn").addEventListener("click", () => {
      authModal.classList.add("hidden");
    });
    authModal.addEventListener("click", (e) => {
      if (e.target.id === "auth-modal") authModal.classList.add("hidden");
    });

    document.getElementById("auth-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      authError.classList.add("hidden");
      const code = document.getElementById("auth-token-input").value.trim();
      try {
        const res = await window.FamilyAPI.verifyToken(code);
        window.FamilyAPI.setToken(code);
        state.session = res;
        authModal.classList.add("hidden");
        renderSessionUI();
        showToast(`Welcome, ${res.label}!`);
        await refreshAll();
      } catch (err) {
        authError.textContent = err.message;
        authError.classList.remove("hidden");
      }
    });

    document.getElementById("logout-btn").addEventListener("click", async () => {
      window.FamilyAPI.setToken("");
      state.session = { authenticated: false, role: "viewer", label: "Guest" };
      renderSessionUI();
      switchView("tree");
      showToast("Signed out");
      await refreshAll(true);
    });

    // Relationship dropdown logic
    const relTypeEl = document.getElementById("f-rel-type");
    const relPersonEl = document.getElementById("f-rel-person");
    const secondWrap = document.getElementById("second-parent-wrap");
    const genderEl = document.getElementById("f-gender");

    const CHILD_REL_TYPES = new Set(["child_of", "son_of", "daughter_of"]);
    const IMPLIED_GENDER = {
      son_of: "male",
      husband_of: "male",
      father_of: "male",
      brother_of: "male",
      daughter_of: "female",
      wife_of: "female",
      mother_of: "female",
      sister_of: "female",
    };

    relTypeEl.addEventListener("change", () => {
      const val = relTypeEl.value;
      relPersonEl.disabled = !val;
      secondWrap.classList.toggle("hidden", !CHILD_REL_TYPES.has(val));
      if (IMPLIED_GENDER[val]) {
        genderEl.value = IMPLIED_GENDER[val];
      }
      if (CHILD_REL_TYPES.has(val) && relPersonEl.value) {
        const { spouses } = getRelatives(Number(relPersonEl.value));
        document.getElementById("f-second-parent").value = spouses.length ? String(spouses[0].id) : "";
      }
    });

    relPersonEl.addEventListener("change", () => {
      if (CHILD_REL_TYPES.has(relTypeEl.value) && relPersonEl.value) {
        const { spouses } = getRelatives(Number(relPersonEl.value));
        document.getElementById("f-second-parent").value = spouses.length ? String(spouses[0].id) : "";
      }
    });

    // Photo compression + upload
    document.getElementById("form-photo-file").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const submitBtn = document.getElementById("form-submit-btn");
      const prevLabel = submitBtn.textContent;
      state.isUploadingPhoto = true;
      submitBtn.disabled = true;
      submitBtn.textContent = "Uploading photo…";
      try {
        showToast("Uploading photo…");
        const compressed = await window.FamilyAPI.compressImageFile(file);
        const res = await window.FamilyAPI.uploadPhoto(compressed);
        state.photoRemoved = false;
        document.getElementById("form-photo-url").value = res.photo_url;
        document.getElementById("form-photo-preview").innerHTML = `<img src="${escapeHtml(res.photo_url)}" alt="" />`;
        document.getElementById("form-remove-photo-btn").classList.remove("hidden");
        showToast("Photo uploaded!");
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.isUploadingPhoto = false;
        submitBtn.disabled = false;
        submitBtn.textContent = prevLabel;
      }
    });

    // Remove photo button
    document.getElementById("form-remove-photo-btn").addEventListener("click", () => {
      state.photoRemoved = true;
      document.getElementById("form-photo-url").value = "";
      document.getElementById("form-photo-file").value = "";
      document.getElementById("form-photo-preview").innerHTML = `<span>No photo</span>`;
      document.getElementById("form-remove-photo-btn").classList.add("hidden");
    });

    // Cancel button
    document.getElementById("form-cancel-btn").addEventListener("click", () => {
      state.editingPersonId = null;
      switchView("tree");
    });

    // Member form submit
    document.getElementById("member-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (state.isUploadingPhoto) {
        showToast("Please wait for the photo upload to finish…", true);
        return;
      }
      if (state.isSubmittingForm) return;

      const submitBtn = document.getElementById("form-submit-btn");
      const prevLabel = submitBtn.textContent;
      state.isSubmittingForm = true;
      submitBtn.disabled = true;
      submitBtn.textContent = "Saving…";

      const targetId = state.editingPersonId || Number(document.getElementById("form-target-id").value) || null;
      let mode = state.formMode || document.getElementById("form-mode").value;
      // Safety guard: if we have a targetId being edited, never create a duplicate person
      if (targetId && mode === "admin-add") mode = "admin-edit";
      if (targetId && mode === "suggest-add") mode = "suggest-edit";

      const payload = {
        full_name: document.getElementById("f-full-name").value.trim(),
        maiden_name: document.getElementById("f-maiden-name").value.trim(),
        gender: document.getElementById("f-gender").value,
        branch: document.getElementById("f-branch").value.trim(),
        birth_year: document.getElementById("f-birth-year").value.trim(),
        death_year: document.getElementById("f-death-year").value.trim(),
        marriage_date: document.getElementById("f-marriage-date").value.trim(),
        is_living: document.getElementById("f-is-living").checked ? 1 : 0,
        birthplace: document.getElementById("f-birthplace").value.trim(),
        bio: document.getElementById("f-bio").value.trim(),
        photo_url: document.getElementById("form-photo-url").value.trim(),
        remove_photo: state.photoRemoved,
      };

      payload.relation_type = document.getElementById("f-rel-type").value;
      payload.related_person_id = document.getElementById("f-rel-person").value
        ? Number(document.getElementById("f-rel-person").value)
        : null;
      payload.second_parent_id = document.getElementById("f-second-parent").value
        ? Number(document.getElementById("f-second-parent").value)
        : null;

      // Client-side branch scope check for scoped owners/contributors
      const activeScope = getActiveBranchScope();
      if (activeScope) {
        if ((mode === "admin-edit" || mode === "suggest-edit") && targetId && !activeScope.allowedIds.has(Number(targetId))) {
          showToast("Outside your assigned branch scope", true);
          state.isSubmittingForm = false;
          submitBtn.disabled = false;
          submitBtn.textContent = prevLabel;
          return;
        }
        if (mode === "admin-add" || mode === "suggest-add") {
          const rid = payload.related_person_id;
          const rtype = payload.relation_type;
          if (!rid || !activeScope.allowedIds.has(Number(rid))) {
            showToast("Please link this new member to a relative inside your assigned branch.", true);
            state.isSubmittingForm = false;
            submitBtn.disabled = false;
            submitBtn.textContent = prevLabel;
            return;
          }
          if (["child_of", "son_of", "daughter_of"].includes(rtype) && !activeScope.descendantsAndSelf.has(Number(rid))) {
            showToast("You cannot add a child under an ancestor above your branch anchor (parallel branch).", true);
            state.isSubmittingForm = false;
            submitBtn.disabled = false;
            submitBtn.textContent = prevLabel;
            return;
          }
          if (["sibling_of", "brother_of", "sister_of"].includes(rtype) && (!activeScope.descendantsAndSelf.has(Number(rid)) || Number(rid) === activeScope.anchorId)) {
            showToast("You cannot add a sibling in a parallel branch.", true);
            state.isSubmittingForm = false;
            submitBtn.disabled = false;
            submitBtn.textContent = prevLabel;
            return;
          }
        }
      }

      try {
        if (mode === "admin-add") {
          const res = await window.FamilyAPI.createPerson(payload);
          showToast(`${res.person.full_name} added to the tree!`);
          state.editingPersonId = null;
          await refreshAll();
          switchView("tree");
          window.FamilyTreeView.focusPerson(res.person.id);
        } else if (mode === "admin-edit" && targetId) {
          await window.FamilyAPI.updatePerson(targetId, payload);
          showToast("Profile updated!");
          state.editingPersonId = null;
          document.getElementById("form-target-id").value = "";
          await refreshAll();
          switchView("tree");
          window.FamilyTreeView.focusPerson(targetId);
        } else if (mode === "suggest-edit" && targetId) {
          await window.FamilyAPI.createSubmission({
            action: "edit_person",
            target_person_id: targetId,
            payload,
          });
          showToast("Edit submitted for admin approval!");
          state.editingPersonId = null;
          await loadMySubmissions();
        } else {
          await window.FamilyAPI.createSubmission({
            action: "add_person",
            payload,
          });
          showToast("Submitted for admin approval!");
          document.getElementById("member-form").reset();
          document.getElementById("form-photo-url").value = "";
          document.getElementById("form-photo-preview").innerHTML = "<span>No photo</span>";
          await loadMySubmissions();
        }
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.isSubmittingForm = false;
        submitBtn.disabled = false;
        submitBtn.textContent = prevLabel;
      }
    });

    // PWA Install Prompt (Android Chrome)
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      document.getElementById("install-pwa-btn").classList.remove("hidden");
    });

    document.getElementById("install-pwa-btn").addEventListener("click", async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      document.getElementById("install-pwa-btn").classList.add("hidden");
    });
  }

  async function bootstrap() {
    window.FamilyTreeView.init((personId) => openProfile(personId));
    window.FamilyAdmin.init({
      showToast,
      applySettings,
      updatePendingBadge,
      getPersonById,
      getTreeSnapshot: () => ({
        settings: state.settings,
        people: state.people,
        relationships: state.relationships,
      }),
      buildGroupedPersonOptions,
      openMemberForm,
      refreshAll,
    });
    setupSearch();
    bindEvents();

    // Register Service Worker for Android PWA support
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }

    await handleMagicLink();
    await refreshSession();
    const hadCache = loadCachedTree();
    await refreshAll(!hadCache);
    if (!hadCache) {
      window.FamilyTreeView.fitToView();
    }

    // Record anonymous visit in background (privacy-friendly, no cookies)
    try {
      const VISITOR_KEY = "family_archive_visitor_id";
      let vid = localStorage.getItem(VISITOR_KEY);
      if (!vid) {
        vid = (crypto && crypto.randomUUID)
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
        localStorage.setItem(VISITOR_KEY, vid);
      }
      const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
      window.FamilyAPI.recordVisit(vid, isMobile ? "mobile" : "desktop");
    } catch {
      // Ignore storage restrictions
    }
  }

  document.addEventListener("DOMContentLoaded", bootstrap);
})();
