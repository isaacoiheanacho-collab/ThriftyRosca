(function () {
  "use strict";
  console.log("[Thrifty] slot engine loaded");
  function initialise() {
    const required = ["tierCards","sumTier","sumTierSub","sumPool","sumAvg","sumRange","slotLabel","slotSlider","readoutBand","readoutKeys","readoutDeposit","readoutMonthly","readoutTotal","slotTableBody","tableCount","netIncome","rent","netIncomeVal","rentVal","fitDepositRequired","fitPill","fitSummary","fitDetail","applyFilter"];
    const missing = required.filter(id => !document.getElementById(id));
    if (missing.length) {
      console.error("[Thrifty] slot engine stopped; missing elements:", missing);
      return;
    }
    try {
      
      /* =============================================================
         THRIFTY SLOT ENGINE
         Anchors from the official tier spec (Slot 1, 50, 100 exact figures).
         Interpolation is linear between anchors so the generated schedule
         matches the provided 100-slot table for £150k to the pound.
         ============================================================= */
      
      const TIERS = {
        "150000": { name:"£150k Tier", sub:"£150,000 property value · 100 members · 100 months", target:150000, pool:15000000,
          slot1:{deposit:37500,monthly:1800}, slot50:{deposit:26364,monthly:1243}, slot100:{deposit:15000,monthly:675} },
        "200000": { name:"£200k Tier", sub:"£200,000 property value · 100 members · 100 months", target:200000, pool:20000000,
          slot1:{deposit:50000,monthly:2400}, slot50:{deposit:35152,monthly:1658}, slot100:{deposit:20000,monthly:900} },
        "250000": { name:"£250k Tier", sub:"£250,000 property value · 100 members · 100 months", target:250000, pool:25000000,
          slot1:{deposit:62500,monthly:3000}, slot50:{deposit:43940,monthly:2072}, slot100:{deposit:25000,monthly:1125} }
      };
      
      const BANDS = [
        { key: "top",    label: "Top Band (1–30)",            short: "Top (1–30)",   min: 1,  max: 30,  pill: "band-top"   },
        { key: "middle", label: "Middle Band (31–70)",         short: "Mid (31–70)",  min: 31, max: 70,  pill: "band-mid"   },
        { key: "entry",  label: "Entry / Rent-Squeezed (71–100)", short: "Entry (71–100)", min: 71, max: 100, pill: "band-entry" }
      ];
      
      const state = {
        tier: "150000",
        slot: 1,
        filter: "all",
        recommended: "middle"
      };
      
      /* ---------- helpers ---------- */
      const gbp = n => "£" + Math.round(n).toLocaleString("en-GB");
      const gbpShort = n => "£" + (n/1000).toFixed(1).replace(/\.0$/,"") + "k";
      const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
      
      function bandFor(slot) {
        return BANDS.find(b => slot >= b.min && slot <= b.max) || BANDS[0];
      }
      
      // Exact integer-pence interpolation: ceiling to a whole pound without float drift.
      function ceilInterpolatedPound(aPounds, bPounds, offset, denominator) {
        const numerator = aPounds * 100 * denominator +
          (bPounds - aPounds) * 100 * offset;
        return Math.ceil(numerator / (denominator * 100));
      }

      function buildSlots(tierKey) {
        const cfg = TIERS[tierKey];
        const raw = [];
        for (let n = 1; n <= 100; n++) {
          let deposit, monthly;
          if (n < 50) {
            deposit = ceilInterpolatedPound(cfg.slot1.deposit, cfg.slot50.deposit, n - 1, 49);
            monthly = ceilInterpolatedPound(cfg.slot1.monthly, cfg.slot50.monthly, n - 1, 49);
          } else {
            deposit = ceilInterpolatedPound(cfg.slot50.deposit, cfg.slot100.deposit, n - 50, 50);
            monthly = ceilInterpolatedPound(cfg.slot50.monthly, cfg.slot100.monthly, n - 50, 50);
          }
          raw.push({slot:n, band:bandFor(n), deposit, monthly});
        }

        // Equalise Slots 1–18 using the ceiling of their mean whole-pound values.
        const bandDeposit = Math.ceil(raw.slice(0,18).reduce((sum,s)=>sum+s.deposit,0) / 18);
        const bandMonthly = Math.ceil(raw.slice(0,18).reduce((sum,s)=>sum+s.monthly,0) / 18);
        raw.slice(0,18).forEach(s => { s.deposit = bandDeposit; s.monthly = bandMonthly; });

        // Month 1 starts with all deposits plus the first monthly pool.
        // Thereafter, carry the remaining balance forward and deliver in slot order.
        const totalDeposits = raw.reduce((sum,s)=>sum+s.deposit,0);
        const monthlyPool = raw.reduce((sum,s)=>sum+s.monthly,0);
        let balance = totalDeposits;
        let nextSlot = 1;
        const months = [];
        for (let month=1; month<=100; month++) {
          balance += monthlyPool;
          const delivered = [];
          while (balance >= cfg.target && nextSlot <= 100) {
            delivered.push(nextSlot);
            balance -= cfg.target;
            nextSlot++;
          }
          months.push({month, delivered, isPauseMonth: delivered.length===0});
        }
        const deliveryBySlot = new Map();
        months.forEach(m => m.delivered.forEach(slot => deliveryBySlot.set(slot,m.month)));
        return raw.map(s => ({
          ...s,
          deliveryMonth: deliveryBySlot.get(s.slot) ?? null,
          isMonth1Band: s.slot <= 18,
          total: s.deposit + s.monthly * 100
        }));
      }

      function buildDeliveryMonths(tierKey) {
        const slots = buildSlots(tierKey);
        const months = Array.from({length:100},(_,i)=>({month:i+1,slots:[],isPauseMonth:true}));
        slots.forEach(s => {
          if (s.deliveryMonth) {
            const m=months[s.deliveryMonth-1];
            m.slots.push(s.slot);
            m.isPauseMonth=false;
          }
        });
        return months;
      }
      
      /* ---------- render: tier cards ---------- */
      function renderTierCards() {
        const host = document.getElementById("tierCards");
        host.innerHTML = Object.entries(TIERS).map(([key, t]) => {
          const slotRows = buildSlots(key);
          const a = (s) => slotRows[s - 1];
          return `
            <article class="tier-card">
              <span class="tier-badge">Tier ${key === "150000" ? "1" : key === "200000" ? "2" : "3"} · ${t.sub.split(" · ")[0]}</span>
              <h3 class="tier-name">${t.name.replace(" Tier","")} <span style="font-weight:500;color:var(--muted);font-size:16px">tier</span></h3>
              <p class="tier-meta">100 members · 100 months · 0% interest</p>
              <div class="tier-pool"><strong>${gbp(t.pool)}</strong><span>pool · avg ${gbp(t.target)}/home</span></div>
              <div class="slot-anchors">
                ${[1, 50, 100].map(s => {
                  const o = a(s);
                  return `<div class="anchor">
                    <span class="anchor-label">Slot ${s}</span>
                    <span class="anchor-dep">${gbp(o.deposit)}</span>
                    <span class="anchor-mo">${gbp(o.monthly)}/mo</span>
                    <span class="anchor-total">${gbp(o.deposit + o.monthly*100)} total</span>
                  </div>`;
                }).join("")}
              </div>
              <button class="btn btn-forest tier-cta" data-goto-tier="${key}">Inspect all 100 slots <span class="btn-arrow">→</span></button>
            </article>
          `;
        }).join("");
      
        host.querySelectorAll("[data-goto-tier]").forEach(btn => {
          btn.addEventListener("click", () => {
            setTier(btn.getAttribute("data-goto-tier"));
            document.getElementById("explorer").scrollIntoView({behavior:"smooth"});
          });
        });
      }
      
      /* ---------- render: summary ---------- */
      function renderSummary() {
        const t = TIERS[state.tier];
        const slots = buildSlots(state.tier);
        document.getElementById("sumTier").textContent = t.name;
        document.getElementById("sumTierSub").textContent = t.sub;
        document.getElementById("sumPool").textContent = gbp(t.pool);
        document.getElementById("sumAvg").textContent = gbp(t.target);
        document.getElementById("sumRange").textContent =
          `${gbpShort(slots[0].total)} → ${gbpShort(slots[99].total)}`;
      }
      
      /* ---------- render: active slot readout ---------- */
      function renderReadout() {
        const slots = buildSlots(state.tier);
        const s = slots[state.slot - 1];
        document.getElementById("slotLabel").textContent = `Slot ${s.slot} (Month ${s.deliveryMonth ?? "pending"} keys)`;
        document.getElementById("slotSlider").value = s.slot;
        const bandEl = document.getElementById("readoutBand");
        bandEl.textContent = s.band.label;
        bandEl.className = "band-pill " + s.band.pill;
        document.getElementById("readoutKeys").textContent = `Month ${s.deliveryMonth ?? "pending"}`;
        document.getElementById("readoutDeposit").textContent = gbp(s.deposit);
        document.getElementById("readoutMonthly").textContent = gbp(s.monthly) + "/mo";
        document.getElementById("readoutTotal").textContent = gbp(s.total);
      }
      
      /* ---------- render: table ---------- */
      function renderTable() {
        const slots = buildSlots(state.tier);
        const tbody = document.getElementById("slotTableBody");
        let rows = slots;
        if (state.filter === "anchors") rows = slots.filter(s => [1,50,100].includes(s.slot));
        else if (state.filter === "top")    rows = slots.filter(s => s.band.key === "top");
        else if (state.filter === "middle") rows = slots.filter(s => s.band.key === "middle");
        else if (state.filter === "entry")  rows = slots.filter(s => s.band.key === "entry");
      
        const labels = {
          all: "Showing all 100 slots",
          anchors: "Showing anchor slots 1, 50 and 100",
          top: "Showing Top Band (slots 1–30)",
          middle: "Showing Middle Band (slots 31–70)",
          entry: "Showing Entry / Rent-Squeezed Band (slots 71–100)"
        };
        document.getElementById("tableCount").textContent =
          `${labels[state.filter]} · FCFS applies inside each band`;
      
        tbody.innerHTML = rows.map(s => {
          const isAnchor = [1,50,100].includes(s.slot);
          const cls = [
            s.slot === state.slot ? "selected" : "",
            isAnchor ? "anchor" : ""
          ].filter(Boolean).join(" ");
          return `<tr class="${cls}" data-slot="${s.slot}">
            <td><span class="slot-name">Slot ${s.slot}</span>${isAnchor ? '<span class="anchor-tag">Anchor</span>' : ''}</td>
            <td><span class="band-pill ${s.band.pill}" style="font-size:9px;padding:2px 8px">${s.band.short}</span></td>
            <td class="num">${gbp(s.deposit)}</td>
            <td class="num">${gbp(s.monthly)}/mo</td>
            <td class="num"><strong>${gbp(s.total)}</strong></td>
          </tr>`;
        }).join("");
      
        tbody.querySelectorAll("tr").forEach(tr => {
          tr.addEventListener("click", () => setSlot(parseInt(tr.getAttribute("data-slot"), 10)));
        });
      }
      
      /* ---------- set state ---------- */
      function setSlot(n) {
        state.slot = clamp(n, 1, 100);
        renderReadout();
        renderTable();
        updateFit();
      }
      
      function setTier(key) {
        state.tier = key;
        document.querySelectorAll(".tier-tab").forEach(t => {
          const active = t.getAttribute("data-tier") === key;
          t.classList.toggle("active", active);
          t.setAttribute("aria-selected", active ? "true" : "false");
        });
        renderSummary();
        renderReadout();
        renderTable();
        updateFit();
      }
      
      function setFilter(key) {
        state.filter = key;
        document.querySelectorAll(".filter-btn").forEach(b => {
          b.classList.toggle("active", b.getAttribute("data-filter") === key);
        });
        renderTable();
      }
      
      /* ---------- selected-slot eligibility ---------- */
      function updateFit() {
        const netIncome = Number(document.getElementById("netIncome").value);
        const rent = Number(document.getElementById("rent").value);
        document.getElementById("netIncomeVal").textContent = gbp(netIncome) + "/mo";
        document.getElementById("rentVal").textContent = gbp(rent) + "/mo";
        const slot = buildSlots(state.tier)[state.slot - 1];
        const deliveryMonth = Number(slot.deliveryMonth);
        const rentMonths = Number.isInteger(deliveryMonth) && deliveryMonth >= 1 && deliveryMonth <= 100 ? Math.max(0, deliveryMonth - 1) : 0;
        const effectiveRent = Math.ceil(rent * rentMonths / 100);
        const disposable = netIncome - effectiveRent;
        const requiredDisposable = slot.monthly + 1000;
        const incomeShortfall = Math.max(0, requiredDisposable - disposable);
        const eligible = incomeShortfall === 0;
        const pill = document.getElementById("fitPill");
        pill.textContent = eligible ? "Eligible for this slot" : "Not eligible for this slot";
        pill.className = "band-pill " + (eligible ? "band-top" : "band-entry");
        document.getElementById("fitSlot").textContent = "Slot " + slot.slot + " · " + gbp(Number(state.tier)) + " tier";
        document.getElementById("fitDepositRequired").textContent = gbp(slot.deposit);
        document.getElementById("fitDepositRequired").textContent = gbp(slot.deposit);
        document.getElementById("fitMonthlyRequired").textContent = gbp(slot.monthly) + "/mo";
        document.getElementById("fitDisposable").textContent = gbp(disposable) + "/mo";
        document.getElementById("fitDetail").dataset.effectiveRent = String(effectiveRent);
        document.getElementById("fitRequiredIncome").textContent = gbp(requiredDisposable) + "/mo";
        const summary = document.getElementById("fitSummary");
        const issues = [];
        if (incomeShortfall > 0) issues.push("Your disposable income is " + gbp(incomeShortfall) + "/mo below the monthly contribution + £1,000 requirement.");
        summary.textContent = eligible
          ? "Your disposable income meets the selected slot's monthly contribution plus £1,000 living buffer, based on the figures entered."
          : issues.join(" ");
        document.getElementById("fitDetail").textContent = "Effective monthly rent is current rent × (delivery month − 1) ÷ 100, rounded up to the next whole pound. Month 1 delivery has £0 effective rent; the rent weighting increases with the number of months before keys. This affects the affordability calculation only: members remain responsible for paying their actual rent until property completion. This is an initial eligibility check, not final approval.";
        document.getElementById("applyFilter").disabled = !eligible;
        document.getElementById("applyFilter").setAttribute("aria-disabled", eligible ? "false" : "true");
      }

      /* ---------- wiring ---------- */
      document.querySelectorAll(".tier-tab").forEach(t => {
        t.addEventListener("click", () => setTier(t.getAttribute("data-tier")));
      });
      document.querySelectorAll(".filter-btn").forEach(b => {
        b.addEventListener("click", () => setFilter(b.getAttribute("data-filter")));
      });
      document.querySelectorAll(".anchor-btns [data-slot]").forEach(b => {
        b.addEventListener("click", () => setSlot(parseInt(b.getAttribute("data-slot"), 10)));
      });
      document.getElementById("slotSlider").addEventListener("input", e => setSlot(+e.target.value));
      document.getElementById("netIncome").addEventListener("input", updateFit);
      document.getElementById("rent").addEventListener("input", updateFit);
      document.getElementById("applyFilter").addEventListener("click", () => {
        const button = document.getElementById("applyFilter");
        if (button.disabled) return;
        window.location.href = "/apply.html?tier=" + encodeURIComponent(state.tier) + "&slot=" + encodeURIComponent(state.slot);
      });
      
      /* ---------- init ---------- */
      renderTierCards();
      renderSummary();
      renderReadout();
      renderTable();
      updateFit();
      
      console.log("[Thrifty] slot engine ready");
    } catch (error) {
      console.error("[Thrifty] slot engine failed:", error);
    }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialise, { once: true });
  } else {
    initialise();
  }
})();