/**
 * Admin Dashboard: Approval Queue, Access Token Manager, Settings & Backups.
 */
window.FamilyAdmin = (() => {
  let ctx = null;

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function init(appContext) {
    ctx = appContext;

    // Admin subtabs
    document.querySelectorAll(".subtab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.adminTab;
        document.querySelectorAll(".subtab").forEach((b) => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".admin-section").forEach((sec) => {
          sec.classList.toggle("active", sec.id === `admin-tab-${target}`);
        });
        if (target === "tokens") loadTokens();
        if (target === "queue") loadQueue();
        if (target === "settings") loadStats();
      });
    });

    // Direct add member button
    document.getElementById("admin-direct-add-btn").addEventListener("click", () => {
      ctx.openMemberForm({ mode: "admin-add" });
    });

    // Create token form
    document.getElementById("create-token-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const label = document.getElementById("t-label").value.trim();
      const customCode = document.getElementById("t-custom-code").value.trim();
      const role = document.getElementById("t-role").value;
      const scopeVal = document.getElementById("t-scope-person").value;
      const scope_person_id = role !== "admin" && scopeVal ? Number(scopeVal) : null;
      try {
        await window.FamilyAPI.createToken({ label, role, token_code: customCode, scope_person_id });
        document.getElementById("t-label").value = "";
        document.getElementById("t-custom-code").value = "";
        document.getElementById("t-scope-person").value = "";
        ctx.showToast("Access token created!");
        await loadTokens();
      } catch (err) {
        ctx.showToast(err.message, true);
      }
    });

    // Site settings form
    document.getElementById("settings-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const site_title = document.getElementById("s-title").value.trim();
      const site_subtitle = document.getElementById("s-subtitle").value.trim();
      try {
        const res = await window.FamilyAPI.updateSettings({ site_title, site_subtitle });
        ctx.applySettings(res.settings);
        ctx.showToast("Site settings saved");
      } catch (err) {
        ctx.showToast(err.message, true);
      }
    });

    // Refresh visitor stats button
    const refreshStatsBtn = document.getElementById("refresh-stats-btn");
    if (refreshStatsBtn) {
      refreshStatsBtn.addEventListener("click", loadStats);
    }

    // Export buttons (works on both GitHub Pages + Supabase and local server)
    document.getElementById("export-json-btn").addEventListener("click", () => {
      const snap = ctx.getTreeSnapshot();
      downloadText(JSON.stringify(snap, null, 2), "family-tree-backup.json", "application/json");
    });
    document.getElementById("export-gedcom-btn").addEventListener("click", () => {
      const snap = ctx.getTreeSnapshot();
      downloadText(buildGedcom(snap), "family-tree.ged", "text/plain");
    });

    // Reset tree button
    document.getElementById("reset-tree-btn").addEventListener("click", async () => {
      const ok = window.confirm(
        "Are you sure? This deletes all people, relationships, and submissions (your tokens and site title are kept)."
      );
      if (!ok) return;
      try {
        await window.FamilyAPI.resetTree();
        ctx.showToast("Tree data cleared. Ready to start fresh!");
        await ctx.refreshAll();
      } catch (err) {
        ctx.showToast(err.message, true);
      }
    });
  }

  function downloadText(content, filename, mimeType) {
    const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
  }

  function buildGedcom(tree) {
    const people = tree.people || [];
    const rels = tree.relationships || [];
    const lines = [
      "0 HEAD",
      "1 SOUR FamilyArchivePWA",
      `2 NAME ${((tree.settings && tree.settings.site_title) || "Our Family Archive").replace(/\r?\n/g, " ")}`,
      "1 GEDC",
      "2 VERS 5.5.1",
      "2 FORM LINEAGE-LINKED",
      "1 CHAR UTF-8",
    ];
    for (const p of people) {
      const parts = (p.full_name || "Unknown").trim().split(/\s+/);
      const surname = (p.maiden_name || parts[parts.length - 1] || "Unknown").trim();
      const given = parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0];
      lines.push(`0 @I${p.id}@ INDI`);
      lines.push(`1 NAME ${given} /${surname}/`);
      if (p.gender === "male") lines.push("1 SEX M");
      else if (p.gender === "female") lines.push("1 SEX F");
      if (p.birth_year || p.birthplace) {
        lines.push("1 BIRT");
        if (p.birth_year) lines.push(`2 DATE ${p.birth_year}`);
        if (p.birthplace) lines.push(`2 PLAC ${p.birthplace}`);
      }
      if (p.death_year) {
        lines.push("1 DEAT");
        lines.push(`2 DATE ${p.death_year}`);
      }
      if (p.bio) lines.push(`1 NOTE ${p.bio.replace(/\r?\n/g, " ")}`);
    }
    const families = new Map();
    for (const r of rels) {
      if (r.type === "spouse") {
        const key = [Math.min(r.person1_id, r.person2_id), Math.max(r.person1_id, r.person2_id)].join("-");
        if (!families.has(key)) families.set(key, { parents: [r.person1_id, r.person2_id], children: [] });
      }
    }
    const parentsOf = new Map();
    for (const r of rels) {
      if (r.type === "parent_child") {
        if (!parentsOf.has(r.person2_id)) parentsOf.set(r.person2_id, []);
        parentsOf.get(r.person2_id).push(r.person1_id);
      }
    }
    for (const [childId, pIds] of parentsOf.entries()) {
      const sorted = Array.from(new Set(pIds)).sort((a, b) => a - b).slice(0, 2);
      const key = sorted.join("-");
      if (!families.has(key)) families.set(key, { parents: sorted, children: [] });
      families.get(key).children.push(childId);
    }
    let idx = 1;
    for (const fam of families.values()) {
      lines.push(`0 @F${idx++}@ FAM`);
      if (fam.parents[0]) lines.push(`1 HUSB @I${fam.parents[0]}@`);
      if (fam.parents[1]) lines.push(`1 WIFE @I${fam.parents[1]}@`);
      for (const cid of fam.children) lines.push(`1 CHIL @I${cid}@`);
    }
    lines.push("0 TRLR");
    return lines.join("\n") + "\n";
  }

  function describeRelation(payload) {
    if (!payload || !payload.relation_type || !payload.related_person_id) return "";
    const p1 = ctx.getPersonById(Number(payload.related_person_id));
    const p2 = payload.second_parent_id ? ctx.getPersonById(Number(payload.second_parent_id)) : null;
    const name1 = p1 ? p1.full_name : `#${payload.related_person_id}`;
    const labels = {
      son_of: "Son of",
      daughter_of: "Daughter of",
      child_of: "Child of",
      wife_of: "Wife of",
      husband_of: "Husband of",
      spouse_of: "Spouse / Partner of",
      father_of: "Father of",
      mother_of: "Mother of",
      parent_of: "Parent of",
      brother_of: "Brother of",
      sister_of: "Sister of",
      sibling_of: "Sibling of",
    };
    const prefix = labels[payload.relation_type];
    if (!prefix) return "";
    if (["son_of", "daughter_of", "child_of"].includes(payload.relation_type) && p2) {
      return `${prefix} ${name1} & ${p2.full_name}`;
    }
    return `${prefix} ${name1}`;
  }

  async function loadQueue() {
    const container = document.getElementById("admin-submissions-list");
    try {
      const res = await window.FamilyAPI.listSubmissions();
      const subs = res.submissions || [];
      const pendingCount = subs.filter((s) => s.status === "pending").length;
      ctx.updatePendingBadge(pendingCount);

      if (!subs.length) {
        container.innerHTML = `<div class="card muted">No submissions yet. Share a contributor token with family members so they can suggest additions.</div>`;
        return;
      }

      container.innerHTML = subs
        .map((s) => {
          const p = s.payload || {};
          const actionLabel =
            s.action === "add_person"
              ? "New Member"
              : `Edit: ${(ctx.getPersonById(s.target_person_id) || {}).full_name || "Existing Member"}`;
          const relText = describeRelation(p);
          const photoHtml = p.photo_url
            ? `<div class="avatar"><img src="${escapeHtml(p.photo_url)}" alt="" /></div>`
            : "";

          const details = [
            p.full_name ? `<strong>${escapeHtml(p.full_name)}</strong>${p.maiden_name ? ` (née ${escapeHtml(p.maiden_name)})` : ""}` : "",
            p.birth_year || p.death_year ? `Years: ${escapeHtml(p.birth_year || "?")} – ${escapeHtml(p.death_year || (p.is_living ? "Living" : "?"))}` : "",
            p.marriage_date ? `Married: ${escapeHtml(p.marriage_date)}` : "",
            p.birthplace ? `Place: ${escapeHtml(p.birthplace)}` : "",
            p.branch ? `Branch: ${escapeHtml(p.branch)}` : "",
            relText ? `Link: <strong>${escapeHtml(relText)}</strong>` : "",
            p.bio ? `Notes: ${escapeHtml(p.bio)}` : "",
          ]
            .filter(Boolean)
            .join("<br/>");

          const actionBar =
            s.status === "pending"
              ? `
              <div class="sub-actions">
                <input type="text" class="sub-note-input" data-sub-id="${s.id}" placeholder="Optional note for contributor…" />
                <button class="btn btn-primary btn-sm approve-sub-btn" data-sub-id="${s.id}">Approve &amp; Publish</button>
                <button class="btn btn-danger btn-sm reject-sub-btn" data-sub-id="${s.id}">Reject</button>
              </div>
              `
              : s.admin_note
              ? `<div class="muted" style="margin-top:8px;">Admin note: ${escapeHtml(s.admin_note)}</div>`
              : "";

          return `
            <div class="submission-card">
              <div class="sub-top">
                <div>
                  <span class="status-pill status-${s.status}">${s.status}</span>
                  <strong style="margin-left:8px;">${escapeHtml(actionLabel)}</strong>
                </div>
                <small class="muted">Submitted by ${escapeHtml(s.submitter_label)}</small>
              </div>
              <div class="sub-body">
                ${photoHtml}
                <div class="sub-details">${details || "<em>No field details</em>"}</div>
              </div>
              ${actionBar}
            </div>
          `;
        })
        .join("");

      container.querySelectorAll(".approve-sub-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = Number(btn.dataset.subId);
          const noteInput = container.querySelector(`.sub-note-input[data-sub-id="${id}"]`);
          try {
            await window.FamilyAPI.approveSubmission(id, {
              admin_note: noteInput ? noteInput.value.trim() : "",
            });
            ctx.showToast("Approved and published to the family tree!");
            await ctx.refreshAll();
          } catch (err) {
            ctx.showToast(err.message, true);
          }
        });
      });

      container.querySelectorAll(".reject-sub-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = Number(btn.dataset.subId);
          const noteInput = container.querySelector(`.sub-note-input[data-sub-id="${id}"]`);
          try {
            await window.FamilyAPI.rejectSubmission(id, noteInput ? noteInput.value.trim() : "");
            ctx.showToast("Submission rejected");
            await loadQueue();
          } catch (err) {
            ctx.showToast(err.message, true);
          }
        });
      });
    } catch (err) {
      container.innerHTML = `<div class="card error-text">${escapeHtml(err.message)}</div>`;
    }
  }

  function getSortedPeopleOptions(selectedId = null) {
    if (ctx.buildGroupedPersonOptions) {
      return ctx.buildGroupedPersonOptions({
        emptyLabel: "Entire Tree (all branches)",
        selectedId,
        prefix: "Branch: ",
      });
    }
    const people = (ctx.getTreeSnapshot().people || []).slice().sort((a, b) =>
      String(a.full_name || "").localeCompare(String(b.full_name || ""))
    );
    return (
      `<option value="">Entire Tree (all branches)</option>` +
      people
        .map(
          (p) =>
            `<option value="${p.id}" ${Number(selectedId) === Number(p.id) ? "selected" : ""}>Branch: ${escapeHtml(p.full_name)}${p.birth_year ? ` (${escapeHtml(p.birth_year)})` : ""}</option>`
        )
        .join("")
    );
  }

  async function openCreateTokenForPerson(personId, personName) {
    document.querySelectorAll(".subtab").forEach((b) => {
      b.classList.toggle("active", b.dataset.adminTab === "tokens");
    });
    document.querySelectorAll(".admin-section").forEach((sec) => {
      sec.classList.toggle("active", sec.id === "admin-tab-tokens");
    });
    await loadTokens();
    const roleEl = document.getElementById("t-role");
    const scopeEl = document.getElementById("t-scope-person");
    const labelEl = document.getElementById("t-label");
    if (roleEl) roleEl.value = "owner";
    if (scopeEl) scopeEl.value = String(personId);
    if (labelEl) {
      labelEl.value = personName ? `${personName} Branch Owner` : "";
      labelEl.focus();
    }
    const formEl = document.getElementById("create-token-form");
    if (formEl && formEl.scrollIntoView) {
      formEl.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  function populateTokenScopeSelect() {
    const sel = document.getElementById("t-scope-person");
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = getSortedPeopleOptions(prev ? Number(prev) : null);
  }

  async function loadTokens() {
    const container = document.getElementById("admin-tokens-list");
    populateTokenScopeSelect();
    try {
      const res = await window.FamilyAPI.listTokens();
      const tokens = res.tokens || [];
      const roleDisplay = {
        viewer: "Full Viewer",
        contributor: "Contributor",
        owner: "Full Owner",
        admin: "Admin",
      };
      container.innerHTML = tokens
        .map((t) => {
          const activeLabel = t.is_active ? "Active" : "Revoked";
          const statusClass = t.is_active ? "status-approved" : "status-rejected";
          const basePath = `${window.location.origin}${window.location.pathname}`;
          const magicUrl = `${basePath}?token=${encodeURIComponent(t.token_code)}`;
          const scopePerson = t.scope_person_id ? ctx.getPersonById(Number(t.scope_person_id)) : null;
          const scopeBadge =
            t.role !== "admin" && t.scope_person_id
              ? `<span class="branch-scope-pill">Branch: ${escapeHtml(scopePerson ? scopePerson.full_name : `#${t.scope_person_id}`)}</span>`
              : "";
          const scopeSelect =
            t.role !== "admin"
              ? `<select class="token-scope-select" data-id="${t.id}" aria-label="Branch scope for ${escapeHtml(t.label)}">${getSortedPeopleOptions(t.scope_person_id)}</select>`
              : "";
          return `
            <div class="token-card">
              <div>
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <strong>${escapeHtml(t.label)}</strong>
                  <span class="role-badge ${t.role}">${roleDisplay[t.role] || t.role}</span>
                  ${scopeBadge}
                  <span class="status-pill ${statusClass}">${activeLabel}</span>
                </div>
                <div style="margin-top:6px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                  <span class="token-code">${escapeHtml(t.token_code)}</span>
                  <small class="muted">${t.last_used_at ? `Last used: ${t.last_used_at.slice(0, 10)}` : "Never used yet"}</small>
                </div>
              </div>
              <div class="token-actions">
                <select class="token-role-select" data-id="${t.id}" aria-label="Change role for ${escapeHtml(t.label)}">
                  <option value="viewer" ${t.role === "viewer" ? "selected" : ""}>Full Viewer (read-only)</option>
                  <option value="contributor" ${t.role === "contributor" ? "selected" : ""}>Contributor (needs approval)</option>
                  <option value="owner" ${t.role === "owner" ? "selected" : ""}>Full Owner (direct edit)</option>
                  <option value="admin" ${t.role === "admin" ? "selected" : ""}>Admin</option>
                </select>
                ${scopeSelect}
                <button class="btn btn-outline btn-sm copy-link-btn" data-url="${escapeHtml(magicUrl)}">Copy Invite Link</button>
                <button class="btn btn-ghost btn-sm toggle-token-btn" data-id="${t.id}" data-active="${t.is_active ? "1" : "0"}">
                  ${t.is_active ? "Revoke" : "Re-enable"}
                </button>
              </div>
            </div>
          `;
        })
        .join("");

      container.querySelectorAll(".token-role-select").forEach((sel) => {
        sel.addEventListener("change", async () => {
          const id = Number(sel.dataset.id);
          const newRole = sel.value;
          try {
            await window.FamilyAPI.updateToken(id, { role: newRole });
            ctx.showToast(`Role updated to ${roleDisplay[newRole] || newRole}`);
            await loadTokens();
          } catch (err) {
            ctx.showToast(err.message, true);
            await loadTokens();
          }
        });
      });

      container.querySelectorAll(".token-scope-select").forEach((sel) => {
        sel.addEventListener("change", async () => {
          const id = Number(sel.dataset.id);
          const newScope = sel.value ? Number(sel.value) : null;
          try {
            await window.FamilyAPI.updateToken(id, { scope_person_id: newScope });
            ctx.showToast(newScope ? "Branch scope updated!" : "Token set to Entire Tree");
            await loadTokens();
          } catch (err) {
            ctx.showToast(err.message, true);
            await loadTokens();
          }
        });
      });

      container.querySelectorAll(".copy-link-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const url = btn.dataset.url;
          try {
            await navigator.clipboard.writeText(url);
            ctx.showToast("Invite link copied! Paste it into WhatsApp or SMS.");
          } catch {
            window.prompt("Copy this invite link:", url);
          }
        });
      });

      container.querySelectorAll(".toggle-token-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = Number(btn.dataset.id);
          const currentlyActive = btn.dataset.active === "1";
          try {
            await window.FamilyAPI.updateToken(id, { is_active: !currentlyActive });
            ctx.showToast(currentlyActive ? "Token revoked" : "Token re-enabled");
            await loadTokens();
          } catch (err) {
            ctx.showToast(err.message, true);
          }
        });
      });
    } catch (err) {
      container.innerHTML = `<div class="card error-text">${escapeHtml(err.message)}</div>`;
    }
  }

  async function loadStats() {
    try {
      const s = await window.FamilyAPI.getVisitorStats();
      document.getElementById("stat-unique-all").textContent = String(s.unique_all_time ?? 0);
      document.getElementById("stat-unique-7d").textContent = String(s.unique_7d ?? 0);
      document.getElementById("stat-unique-30d").textContent = String(s.unique_30d ?? 0);
      document.getElementById("stat-total-views").textContent = String(s.total_views ?? 0);
      document.getElementById("stat-device-breakdown").textContent =
        `By device: ${s.mobile_visitors ?? 0} mobile · ${s.desktop_visitors ?? 0} desktop`;
    } catch (err) {
      document.getElementById("stat-device-breakdown").textContent = err.message;
    }
  }

  return {
    init,
    loadQueue,
    loadTokens,
    loadStats,
    populateTokenScopeSelect,
    openCreateTokenForPerson,
  };
})();
