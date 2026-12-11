import { MAKES, MODELS, KEYWORDS } from "../js/searchData.js";
import { navigate } from "../js/router.js";
import { supabase } from "../js/api.js";
import { parseIntent } from "../js/aiEngine.js";
import { calculateMonthly } from "../js/financeEngine.js";
import { mapToBrowseFilters, searchVehicles } from "../js/searchAdapter.js";
import { setParams } from "../js/urlState.js";
import { parseSearchIntent, getSmartSuggestions } from "../js/searchIntent.js";
import { renderVehicleCard, renderVehicleCardSkeletons } from "./vehicleCard.js";
import { getCardDetailLevel } from "../js/cardDetailPreference.js";
import { getHomepageInventory, getHomepageInventoryOptions, getHomepageContextualCounts, getHomepageOwnerNewPreviewBranches, combineHomepageOwnerNewPreviewResults } from "../js/homepageInventory.js";
import { getMakes, getModels, initializeCatalog } from "../js/catalog.js";

/* ==========================
PHASE 4: PREMIUM HOMEPAGE SEARCH
========================== */

let debounceTimer;
let activeIndex = -1;
let suggestionItems = [];
let isMouseOver = false;
let searchTokens = [];
let vehicleCountCache = {};

/* PHASE 3B ? homepage Preview Results presentation mode.
   "list" = single-column stack of the existing cards (default).
   "grid" = responsive multi-column grid of the same cards.
   This is pure presentation state; it never affects the search
   query, filters or results data. Defaults back to list on refresh. */
let previewViewMode = "list";

/* ==========================
FILTER METADATA
========================== */

const FILTER_TYPES = {
  make: { label: "Make", singleSelect: true, urlParam: "make" },
  model: { label: "Model", singleSelect: true, urlParam: "model" },
  body: { label: "Body Type", singleSelect: true, urlParam: "body" },
  fuel: { label: "Fuel", singleSelect: true, urlParam: "fuel" },
  trans: { label: "Transmission", singleSelect: true, urlParam: "trans" },
  drive: { label: "Drive", singleSelect: true, urlParam: "drive" },
  colour: { label: "Colour", singleSelect: true, urlParam: "colours" },
  condition: { label: "Condition", singleSelect: true, urlParam: "condition" },
  seller: { label: "Seller", singleSelect: true, urlParam: "seller" },
  province: { label: "Province", singleSelect: true, urlParam: "province" },
  batteryCapacity: { label: "Battery", singleSelect: true, urlParam: "batteryCapacity" },
  batteryRange: { label: "Battery Range", singleSelect: true, urlParam: "batteryRange" },
  chargingTime: { label: "Charging", singleSelect: true, urlParam: "chargingTime" },
  engineCapacity: { label: "Engine", singleSelect: true, urlParam: "engineCapacity" },
  cabConfiguration: { label: "Cab", singleSelect: true, urlParam: "cabConfiguration" },
  vehicleType: { label: "Vehicle Type", singleSelect: true, urlParam: "vehicleType" },
  variant: { label: "Variant", singleSelect: true, urlParam: "variant" },
  year: { label: "Year", singleSelect: true, urlParam: "yearFrom" },
  seats: { label: "Seats", singleSelect: false, urlParam: "seats" },
  owners: { label: "Ownership", singleSelect: true, urlParam: "owners" },
  /* PHASE 2 FIX (additive): mileage + city tokens reuse the
     EXISTING Browse urlParams (mileage ceiling / city filter) */
  mileage: { label: "Mileage", singleSelect: true, urlParam: "mileage" },
  city: { label: "City", singleSelect: true, urlParam: "city" }
};

const BOOLEAN_FLAGS = [
  { type: "warrantyIncluded", label: "Warranty", urlParam: "warrantyIncluded", keywords: ["warranty"] },
  { type: "certifiedPreOwned", label: "Certified", urlParam: "certifiedPreOwned", keywords: ["certified","cpo"] },
  { type: "accidentFree", label: "Accident Free", urlParam: "accidentFree", keywords: ["accident free"] },
  { type: "roadworthyCertified", label: "Roadworthy", urlParam: "roadworthyCertified", keywords: ["roadworthy"] },
  { type: "featured", label: "Featured", urlParam: "is_featured", keywords: ["featured"] },
  { type: "special", label: "Specials", urlParam: "is_special", keywords: ["special","specials"] },
  { type: "priceNegotiable", label: "Best Value", urlParam: "priceNegotiable", keywords: ["best value","price reduced"] },
  { type: "fastCharge", label: "Fast Charging", urlParam: "fastCharge", keywords: ["fast charging"] },
  /* PHASE 2 FIX (additive): FSH wording maps onto the EXISTING
     serviceHistory boolean filter on Browse */
  { type: "fullServiceHistory", label: "FSH", urlParam: "serviceHistory", value: true, keywords: ["fsh","full service history","complete service history"] },
  { type: "financeAvailable", label: "Finance", urlParam: "financeAvailable", keywords: ["finance available"] },
  { type: "premiumDealer", label: "Premium Dealer", urlParam: "premiumDealer", keywords: ["premium dealer"] },
  { type: "commercialVehicle", label: "Commercial", urlParam: "commercialVehicle", keywords: ["commercial vehicle"] },
  { type: "evOnly", label: "Electric", urlParam: "evOnly", keywords: ["electric","ev"] },
  { type: "oneOwner", label: "One Owner", urlParam: "owners", value: "1", keywords: ["one owner"] },
  { type: "servicePlanIncluded", label: "Service Plan", urlParam: "servicePlanIncluded", keywords: ["service plan"] },
  { type: "maintenancePlanIncluded", label: "Maintenance Plan", urlParam: "maintenancePlanIncluded", keywords: ["maintenance plan"] }
];

/* ==========================
PHASE 20: HOMEPAGE FILTER CAPSULES
Labels are fixed; values come from the shared catalog
(js/catalog.js) ? nothing vehicle-related is hard-coded here.
========================== */

const CAPSULE_DEFS = [
  { type: "make", label: "All Makes" },
  { type: "model", label: "Model" },
  { type: "body", label: "All Body Types" },
  { type: "fuel", label: "Fuel" },
  { type: "trans", label: "Transmission" },
  { type: "owners", label: "Ownership" },
  { type: "verification", label: "Verification" },
  { type: "priceMax", label: "Price" },
  { type: "year", label: "Year" }
];

let openCapsule = null;
let capsuleGlobalListenersBound = false;
let mobileFilterBodyOverflow = "";
let mobileFilterBodyLocked = false;
let mobileFilterBodyPosition = "";
let mobileFilterBodyTop = "";
let mobileFilterBodyWidth = "";
let mobileFilterScrollY = 0;

const capsuleCache = {
  makes: null,
  body: null,
  fuel: null,
  trans: null,
  owners: null,
  verification: null,
  modelsByMake: {}
};

function getToken(type){
  return searchTokens.find(t => t.type === type);
}

/* ==========================
TOKENS
========================== */

function renderTokens() {
  refreshCapsules();
  if(document.getElementById("qfBody")) refreshHomepageQuickFilterOptions().catch(() => {});
  /* PROMINENT CLEAR FILTERS: shown beside the chips whenever any
     filter/smart token is active, hidden when the state is default.
     Same existing clearAll() ? no duplicated clearing logic. */
  const chipsClearBtn = document.getElementById("chipsClearBtn");
  if(chipsClearBtn) chipsClearBtn.classList.toggle("hidden", !searchTokens.length);
  const container = document.getElementById("tokenContainer");
  if(!container) return;
  if(!searchTokens.length) {
    container.innerHTML = "";
    container.classList.add("hidden");
    updateMobileFilterSummary();
    return;
  }
  container.classList.remove("hidden");
  container.innerHTML = searchTokens.map((t, i) => `
    <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#eef3f9] border border-slate-200 text-[13px] font-medium text-[#081120] whitespace-nowrap">
      ${t.label}
      <button onclick="removeSearchToken(${i})" class="text-slate-400 hover:text-red-500 transition-colors leading-none text-[15px]">&times;</button>
    </span>
  `).join("");
  updateMobileFilterSummary();
}

window.removeSearchToken = function(index) {
  if(index >= 0 && index < searchTokens.length) {
    searchTokens.splice(index, 1);
    renderTokens();
    document.getElementById("q")?.focus();
    updatePreview();
  }
};

/* PHASE 4.6: expose the EXISTING serializer so the preview footer link
   and the new "View All" toolbar button both go through this one
   function ? a single source of truth for token ? Browse URL params. */
window.navigateToBrowseWithTokens = navigateToBrowseWithTokens;

function buildBrowseUrlFromTokens() {
  const params = new URLSearchParams();
  searchTokens.forEach(t => {
    const ft = FILTER_TYPES[t.type];
    if(ft) {
      if(ft.urlParam === "seats") params.append(ft.urlParam, t.value);
      else params.set(ft.urlParam, t.value);
      return;
    }
    const bf = BOOLEAN_FLAGS.find(b => b.type === t.type);
    if(bf) { params.set(bf.urlParam, t.value || "true"); return; }
    if(t.type === "priceMax") { params.set("priceMax", t.value); return; }
    if(t.type === "smartQuery") { params.set("q", t.value); return; }
    if(t.type === "oneOwner") { params.set("owners", "1"); }
    if(t.type === "verification") { params.set(t.value, "true"); return; }
  });
  return "/browse?" + params.toString();
}

function navigateToBrowseWithTokens() {
  if(!searchTokens.length) return;
  const url = buildBrowseUrlFromTokens();
  searchTokens = [];
  renderTokens();
  navigate(url);
}

/* ==========================
EXPORTED HTML
========================== */

export function SearchBar(){
  setTimeout(init, 0);
  return `
<div class="relative w-full mx-auto">

  <!-- SEARCH BAR -->
  <div class="flex items-stretch min-h-[40px] bg-white rounded-[8px] px-2.5 py-0.5 flex-wrap shadow-sm border border-slate-100">
    <div class="flex-1 flex flex-wrap items-center gap-2 min-w-0">
      <div id="tokenContainer" class="hidden flex flex-wrap items-center gap-1"></div>
      <!-- PROMINENT CLEAR FILTERS: sits directly beside the active
           chips/tokens so it is obvious whenever filters are active.
           Reuses the EXISTING clearAll() reset logic (single source
           of truth ? no second reset implementation). -->
      <button id="chipsClearBtn" type="button" class="hidden shrink-0 inline-flex items-center gap-1 text-[11px] font-semibold text-red-500 bg-red-50 border border-red-200 hover:bg-red-100 rounded-full px-2.5 py-1 transition">
        <span class="leading-none">&times;</span> Clear Filters
      </button>
      <input id="q" placeholder="Search make, model, body type, fuel..."
      class="flex-1 min-w-[120px] h-[30px] bg-transparent text-[14px] font-medium text-[#081120] placeholder:text-slate-400 outline-none" autocomplete="off">
    </div>
    <button id="homeMobileFilterOpen" type="button" class="home-mobile-filter-icon" aria-label="Open vehicle filters" title="Open vehicle filters" aria-haspopup="dialog" aria-expanded="false" aria-controls="homeMobileFilterSheet">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>
    </button>
    <button id="go" class="h-[28px] px-2 bg-[#E48A2F] text-white text-[12px] font-semibold rounded-[6px] hover:brightness-105 transition min-w-[80px] shrink-0">Search Vehicles</button>
  </div>

  <!-- Existing selected-token nodes move below the search row on mobile. -->
  <div id="homeMobileActiveTokens" class="hidden" aria-live="polite">
    <div id="homeMobileTokenSlot"></div>
  </div>

  <!-- QUICK FILTERS (toggleable) -->
  <div id="quickFilters" class="hidden mt-1.5">
    <div class="bg-white rounded-[10px] border border-slate-200 shadow-sm p-2.5">
      <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-1.5">
        <div>
          <label class="block text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">Body</label>
          <select id="qfBody" class="w-full text-[12px] h-[30px] rounded-[6px] border border-slate-200 bg-white px-1.5 text-slate-700 outline-none focus:border-[#E48A2F]">
            <option value="">Any</option>
          </select>
        </div>
        <div>
          <label class="block text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">Fuel</label>
          <select id="qfFuel" class="w-full text-[12px] h-[30px] rounded-[6px] border border-slate-200 bg-white px-1.5 text-slate-700 outline-none focus:border-[#E48A2F]">
            <option value="">Any</option>
          </select>
        </div>
        <div>
          <label class="block text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">Trans</label>
          <select id="qfTrans" class="w-full text-[12px] h-[30px] rounded-[6px] border border-slate-200 bg-white px-1.5 text-slate-700 outline-none focus:border-[#E48A2F]">
            <option value="">Any</option>
          </select>
        </div>
        <div>
          <label class="block text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">Condition</label>
          <select id="qfCondition" class="w-full text-[12px] h-[30px] rounded-[6px] border border-slate-200 bg-white px-1.5 text-slate-700 outline-none focus:border-[#E48A2F]">
            <option value="">Any</option><option value="new">New</option><option value="pre-owned">Pre-Owned</option>
          </select>
        </div>
        <div>
          <label class="block text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">Seller</label>
          <select id="qfSeller" class="w-full text-[12px] h-[30px] rounded-[6px] border border-slate-200 bg-white px-1.5 text-slate-700 outline-none focus:border-[#E48A2F]">
            <option value="">Any</option><option value="dealer">Dealer</option><option value="private">Private</option>
          </select>
        </div>
        <div>
          <label class="block text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1">Price</label>
          <select id="qfPrice" class="w-full text-[12px] h-[30px] rounded-[6px] border border-slate-200 bg-white px-1.5 text-slate-700 outline-none focus:border-[#E48A2F]">
            <option value="">Any</option>
          </select>
        </div>
      </div>
      <div class="flex items-center justify-between mt-2 pt-2 border-t border-slate-100">
        <button id="clearAllBtn" class="text-[11px] font-medium text-slate-400 hover:text-red-500 transition">Clear Filters</button>
      </div>
    </div>
  </div>

  <!-- FILTER CAPSULES (PHASE 20): Make / Model / Body Type / Fuel / Transmission / Ownership / Verification / View More -->
  <div id="homeFilterCapsules" class="home-filter-toolbar flex flex-nowrap items-center gap-1.5 mt-2 px-0.5 min-w-0">
    <div class="home-filter-capsule-rail flex flex-nowrap items-center gap-1.5 min-w-0">
      ${CAPSULE_DEFS.map(renderCapsuleButton).join("")}
    </div>
    ${renderViewMoreButton()}
  </div>

  <div id="homeMobileFilterSheet" class="home-mobile-filter-sheet" aria-hidden="true">
    <div class="home-mobile-filter-backdrop" data-home-filter-close aria-hidden="true"></div>
    <section class="home-mobile-filter-panel" role="dialog" aria-modal="true" aria-labelledby="homeMobileFilterTitle" tabindex="-1">
      <header class="home-mobile-filter-header">
        <div>
          <h2 id="homeMobileFilterTitle">Filters</h2>
          <p id="homeMobileFilterSummary">No filters selected</p>
        </div>
        <button type="button" class="home-mobile-filter-close" data-home-filter-close aria-label="Close filters">
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </header>
      <div id="homeMobileFilterScroll" class="home-mobile-filter-scroll">
        <p class="home-mobile-filter-help">Choose from every filter available on the homepage. Changes update your results as you select them.</p>
        <div id="homeMobileFilterList"></div>
      </div>
      <footer class="home-mobile-filter-footer">
        <button id="homeMobileFilterClear" type="button">Clear All</button>
        <button id="homeMobileFilterApply" type="button"><span>Show Matching Vehicles</span><span id="homeMobileResultCount"></span></button>
      </footer>
    </section>
  </div>

  <!-- SUGGESTIONS -->
  <div id="suggestions" class="absolute left-0 right-0 hidden mt-1 z-50 bg-white rounded-[12px] shadow-[0_12px_36px_rgba(15,23,42,0.1)] overflow-hidden border border-slate-100" style="max-height:360px;overflow-y:auto"></div>

  <!-- PREVIEW -->
  <div id="homepagePreview" class="hidden mt-3">
    <div class="flex items-center justify-between gap-2 mb-2 flex-wrap">
      <div class="flex items-center gap-2.5 min-w-0 flex-wrap">
        <div class="text-[12px] font-semibold text-slate-400" id="previewHeading">Preview Results</div>
        <!-- PHASE 3B LIST / GRID VIEW SWITCHER ? presentation only,
             does NOT touch search, filters or result data. -->
        <div id="previewViewToggle" class="preview-view-toggle" role="group" aria-label="Results view">
          <button type="button" data-view="list" class="preview-view-btn preview-view-active" aria-pressed="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/></svg>
            <span>List</span>
          </button>
          <button type="button" data-view="grid" class="preview-view-btn" aria-pressed="false">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/></svg>
            <span>Grid</span>
          </button>
        </div>
      </div>
      <!-- RESULT TOOLBAR ACTIONS (wrap cleanly on narrow screens) -->
      <div class="flex items-center gap-2 flex-wrap shrink-0">
        <!-- PHASE 4.6 VIEW ALL: navigates to /browse with the EXACT same
             active token state, reusing the EXISTING navigateToBrowseWithTokens()
             URL serializer (identical parameter format to the homepage
             Search Vehicles flow and the existing preview footer link).
             Pure navigation ? no new filtering logic. -->
        <button id="previewViewAllBtn" type="button" class="hidden shrink-0 inline-flex items-center gap-1 text-[11px] font-semibold text-[#E48A2F] bg-[#E48A2F]/10 border border-[#E48A2F]/25 hover:bg-[#E48A2F]/20 rounded-full px-2.5 py-1 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[#E48A2F]/50">
          View All <span aria-hidden="true">&rarr;</span>
        </button>
        <!-- VISIBLE CLEAR FILTERS (reuses the existing clearAll() reset logic) -->
        <button id="previewClearBtn" type="button" class="text-[11px] font-semibold text-slate-500 hover:text-red-500 transition">Clear Filters</button>
      </div>
    </div>
    <div id="previewGrid" class="grid gap-2 preview-list"></div>
    <div id="previewFooter" class="mt-2 text-center"></div>
  </div>

  <div id="filterPanel" class="hidden"></div>
  <div id="liveChips" class="hidden"></div>
  <div id="resultCount" class="hidden"></div>
  <div id="aiFeedback" class="hidden"></div>
</div>`;
}

/* ==========================
INIT
========================== */

function injectMakeSelectorStyles(){
  if(document.getElementById("hfcMakeStyles")) return;
  const style = document.createElement("style");
  style.id = "hfcMakeStyles";
  style.textContent = `
.hfc-dd { min-width: 320px; max-width: 420px; }
.hfc-make-wrap { display:flex; flex-direction:column; gap:8px; padding:10px; }
.hfc-make-search { width:100%; padding:8px 10px; border:1px solid #cbd5e1; border-radius:8px; font-size:14px; }
.hfc-make-search:focus-visible { outline: 2px solid #0A58FF; outline-offset: 2px; border-color: #0A58FF; }
.hfc-make-list { max-height: 260px; overflow-y:auto; overscroll-behavior: contain; display:flex; flex-direction:column; gap:4px; }
.hfc-make-row { display:flex; align-items:center; gap:8px; padding:7px 8px; border-radius:6px; cursor:pointer; }
.hfc-make-row:hover { background:#f1f5f9; }
.hfc-make-row input[type="checkbox"] { margin:0; accent-color: #0A58FF; }
.hfc-make-row input[type="checkbox"]:focus-visible { outline: 2px solid #0A58FF; outline-offset: 2px; border-radius: 2px; }
.hfc-make-row input:checked + span { font-weight: 600; color: #0A58FF; }
.hfc-make-row span:nth-child(2) { flex:1; font-size:14px; color:#0f172a; }
.hfc-make-count { font-size:12px; color:#64748b; font-weight:600; }
.hfc-make-actions { display:flex; gap:10px; justify-content:flex-end; padding-top:10px; border-top:1px solid #e2e8f0; }
.hfc-make-actions .hfc-clear {
  width: auto;
  min-width: 64px;
  flex: none;
  padding: 8px 14px;
  font-size: 12px;
  font-weight: 600;
  color: #6B7280;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  text-align: center;
}
.hfc-make-actions .hfc-clear:hover {
  background: #f3f4f6;
  border-color: #cbd5e1;
  color: #0A192F;
}
.hfc-make-actions .hfc-clear:focus-visible {
  outline: 2px solid #0A58FF;
  outline-offset: 2px;
}
.hfc-make-actions .hfc-opt.hfc-selected {
  width: auto;
  min-width: 64px;
  flex: none;
  padding: 8px 16px;
  font-size: 12px;
  font-weight: 600;
  color: #ffffff;
  background: #0A58FF;
  border: 1px solid #0A58FF;
  border-radius: 8px;
  text-align: center;
}
.hfc-make-actions .hfc-opt.hfc-selected:hover {
  background: #0a4ed1;
  border-color: #0a4ed1;
}
.hfc-make-actions .hfc-opt.hfc-selected:focus-visible {
  outline: 2px solid #0A58FF;
  outline-offset: 2px;
}
`;
  document.head.appendChild(style);
}

function init(){
  injectMakeSelectorStyles();
  injectMobileFilterStyles();
  fillMakes();
  injectMakeSelectorStyles();
  bindEvents();
  bindCapsuleGlobalListeners();
  bindMobileFilterUi();
  refreshCapsules();
  syncHomepageFilters();
  initializeCatalog().catch(() => {});
  refreshHomepageQuickFilterOptions().catch(error => console.warn("Homepage filter options unavailable:", error));

  /* PERFORMANCE FIX: removed a "pre-warm" request here that used
     count:"exact", head:true ? that mode never returns rows, so it
     could never populate vehicleCountCache. It was a wasted network
     request on every homepage load with zero effect. */
}

function injectMobileFilterStyles(){
  if(document.getElementById("homeMobileFilterStyles")) return;
  const style = document.createElement("style");
  style.id = "homeMobileFilterStyles";
  style.textContent = `
#homeMobileFilterOpen,#homeMobileActiveTokens,#homeMobileFilterSheet{display:none}
@media(max-width:767px){
  #homeMobileFilterOpen{width:46px;height:48px;min-width:46px;flex:0 0 46px;display:flex !important;align-items:center;justify-content:center;padding:0;border:1px solid #dbe4ef;border-radius:9px;background:#f8fbff;color:#0A192F;box-shadow:0 1px 4px rgba(15,23,42,.05);touch-action:manipulation}
  #homeMobileFilterOpen:focus-visible,.home-mobile-filter-close:focus-visible,.home-mobile-filter-footer button:focus-visible{outline:3px solid rgba(228,138,47,.35);outline-offset:2px}
  #homeMobileFilterOpen svg{width:21px;height:21px;color:#0A192F}
  #homeMobileActiveTokens:not(.hidden){display:flex !important;align-items:flex-start;gap:8px;padding:8px 1px 0;min-width:0}
  #homeMobileTokenSlot{display:flex;flex:1;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
  #homeMobileTokenSlot #tokenContainer{display:contents}
  #homeMobileTokenSlot #chipsClearBtn{min-height:36px;padding:6px 10px}
  #homeFilterCapsules{display:none !important}
  #homeMobileFilterSheet{position:fixed;inset:0;z-index:1200;display:flex !important;align-items:flex-end;justify-content:center;background:rgba(8,17,32,.46);opacity:0;visibility:hidden;pointer-events:none;transition:opacity .18s ease,visibility .18s ease;overscroll-behavior:contain}
  #homeMobileFilterSheet.is-open{opacity:1;visibility:visible;pointer-events:auto}
  .home-mobile-filter-backdrop{position:absolute;inset:0;width:100%;height:100%;border:0;background:transparent}
  .home-mobile-filter-panel{position:relative;z-index:1;width:min(100%,620px);height:min(88dvh,860px);max-height:calc(100dvh - env(safe-area-inset-top) - 8px);display:flex;flex-direction:column;overflow:hidden;border-radius:22px 22px 0 0;background:#fff;box-shadow:0 -12px 40px rgba(8,17,32,.18);padding-bottom:env(safe-area-inset-bottom);outline:none}
  .home-mobile-filter-header{min-height:76px;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:16px 18px 12px;border-bottom:1px solid #eef2f7}
  .home-mobile-filter-header h2{margin:0;color:#081120;font-size:20px;font-weight:800;letter-spacing:-.02em}
  .home-mobile-filter-header p{margin:3px 0 0;color:#64748b;font-size:12px}
  .home-mobile-filter-close{width:44px;height:44px;flex:0 0 44px;display:grid;place-items:center;border:1px solid #e2e8f0;border-radius:50%;background:#fff;color:#334155}
  .home-mobile-filter-close svg{width:20px;height:20px}
  .home-mobile-filter-scroll{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;padding:14px 16px 20px}
  .home-mobile-filter-help{margin:0 0 12px;color:#64748b;font-size:12px;line-height:1.45}
  #homeMobileFilterList{display:flex;flex-direction:column;gap:8px}
  #homeMobileFilterList [data-capsule]{width:100%;min-width:0;padding:0;border:1px solid #e2e8f0;border-radius:12px;background:#fff}
  #homeMobileFilterList [data-capsule] .hfc-btn{width:100%;max-width:none;min-height:48px;justify-content:space-between;padding:10px 13px;border:0;border-radius:12px;text-align:left;font-size:14px}
  #homeMobileFilterList [data-capsule] .hfc-btn.hfc-active{color:#0A192F;background:#f5f8fc}
  #homeMobileFilterList #hfcViewMore{min-height:44px;justify-content:center;margin-top:2px;border-color:#dbe4ef}
  .home-mobile-filter-footer{display:flex;align-items:center;gap:10px;padding:12px 16px calc(12px + env(safe-area-inset-bottom));border-top:1px solid #e8edf3;background:#fff}
  .home-mobile-filter-footer button{min-height:48px;border-radius:11px;font-size:14px;font-weight:750}
  #homeMobileFilterClear{flex:0 0 auto;padding:0 15px;border:1px solid #dbe2ea;background:#fff;color:#334155}
  #homeMobileFilterApply{flex:1;display:flex;align-items:center;justify-content:center;gap:8px;padding:0 14px;border:1px solid #E48A2F;background:#E48A2F;color:#fff}
  #homeMobileResultCount{font-size:12px;font-weight:600;opacity:.9}
  .hfc-dd{z-index:1300 !important;max-height:min(60dvh,480px);overflow-y:auto;overscroll-behavior:contain}
}
@media(prefers-reduced-motion:reduce){#homeMobileFilterSheet{transition:none}}
`;
  document.head.appendChild(style);
}

function bindMobileFilterUi(){
  const openButton = document.getElementById("homeMobileFilterOpen");
  const sheet = document.getElementById("homeMobileFilterSheet");
  const panel = sheet?.querySelector(".home-mobile-filter-panel");
  const desktopCapsules = document.getElementById("homeFilterCapsules");
  const capsuleRail = desktopCapsules?.querySelector(".home-filter-capsule-rail");
  const viewMoreButton = document.getElementById("hfcViewMore");
  const mobileList = document.getElementById("homeMobileFilterList");
  const tokenContainer = document.getElementById("tokenContainer");
  const chipsClearButton = document.getElementById("chipsClearBtn");
  const tokenSlot = document.getElementById("homeMobileTokenSlot");
  const input = document.getElementById("q");
  if(!openButton || !sheet || !desktopCapsules || !capsuleRail || !viewMoreButton || !mobileList || !input || !tokenSlot) return;
  document.body.appendChild(sheet);

  const mobileQuery = window.matchMedia("(max-width: 767px)");
  const syncPresentation = () => {
    if(mobileQuery.matches){
      while(capsuleRail.firstElementChild) mobileList.appendChild(capsuleRail.firstElementChild);
      mobileList.appendChild(viewMoreButton);
      tokenSlot.appendChild(tokenContainer);
      tokenSlot.appendChild(chipsClearButton);
      desktopCapsules.classList.add("hidden");
    } else {
      while(mobileList.firstElementChild){
        const child = mobileList.firstElementChild;
        if(child === viewMoreButton) desktopCapsules.appendChild(child);
        else capsuleRail.appendChild(child);
      }
      input.parentElement.insertBefore(tokenContainer, input);
      input.parentElement.insertBefore(chipsClearButton, input);
      desktopCapsules.classList.remove("hidden");
      closeHomeMobileFilters(false);
    }
  };
  const closeButtons = sheet.querySelectorAll("[data-home-filter-close]");
  openButton.addEventListener("click", () => openHomeMobileFilters());
  closeButtons.forEach(button => button.addEventListener("click", () => closeHomeMobileFilters()));
  document.getElementById("homeMobileFilterClear")?.addEventListener("click", clearAll);
  document.getElementById("homeMobileFilterApply")?.addEventListener("click", () => {
    closeAllCapsules();
    closeHomeMobileFilters();
    const preview = document.getElementById("homepagePreview");
    if(preview && !preview.classList.contains("hidden")) preview.scrollIntoView({ behavior:"smooth", block:"start" });
  });
  sheet.addEventListener("keydown", event => {
    if(event.key === "Escape"){
      event.stopPropagation();
      closeAllCapsules();
      closeHomeMobileFilters();
      return;
    }
    if(event.key !== "Tab") return;
    const focusable = [...sheet.querySelectorAll("button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex='-1'])")].filter(el => el.getClientRects().length);
    if(!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if(event.shiftKey && document.activeElement === first){ event.preventDefault(); last.focus(); }
    else if(!event.shiftKey && document.activeElement === last){ event.preventDefault(); first.focus(); }
  });
  mobileQuery.addEventListener?.("change", syncPresentation);
  syncPresentation();
  updateMobileFilterSummary();

  const heading = document.getElementById("previewHeading");
  let headingObserver = null;
  if(heading && typeof MutationObserver === "function"){
    headingObserver = new MutationObserver(updateMobileFilterSummary);
    headingObserver.observe(heading, { childList:true, characterData:true, subtree:true });
  }
  const lifecycleObserver = new MutationObserver(() => {
    if(openButton.isConnected) return;
    closeHomeMobileFilters(false);
    closeAllCapsules();
    headingObserver?.disconnect();
    sheet.remove();
    lifecycleObserver.disconnect();
  });
  lifecycleObserver.observe(document.getElementById("app") || document.body, { childList:true, subtree:true });
}

function openHomeMobileFilters(){
  const sheet = document.getElementById("homeMobileFilterSheet");
  if(!sheet) return;
  closeAllCapsules();
  mobileFilterBodyOverflow = document.body.style.overflow;
  mobileFilterBodyPosition = document.body.style.position;
  mobileFilterBodyTop = document.body.style.top;
  mobileFilterBodyWidth = document.body.style.width;
  mobileFilterScrollY = window.scrollY;
  document.body.style.overflow = "hidden";
  document.body.style.position = "fixed";
  document.body.style.top = `-${mobileFilterScrollY}px`;
  document.body.style.width = "100%";
  mobileFilterBodyLocked = true;
  sheet.classList.add("is-open");
  sheet.setAttribute("aria-hidden", "false");
  document.getElementById("homeMobileFilterOpen")?.setAttribute("aria-expanded", "true");
  requestAnimationFrame(() => sheet.querySelector(".home-mobile-filter-close")?.focus());
}

function closeHomeMobileFilters(restoreFocus = true){
  const sheet = document.getElementById("homeMobileFilterSheet");
  const wasOpen = sheet?.classList.contains("is-open") || mobileFilterBodyLocked;
  if(sheet){
    sheet.classList.remove("is-open");
    sheet.setAttribute("aria-hidden", "true");
    document.getElementById("homeMobileFilterOpen")?.setAttribute("aria-expanded", "false");
  }
  if(wasOpen) closeAllCapsules();
  if(mobileFilterBodyLocked){
    document.body.style.overflow = mobileFilterBodyOverflow;
    document.body.style.position = mobileFilterBodyPosition;
    document.body.style.top = mobileFilterBodyTop;
    document.body.style.width = mobileFilterBodyWidth;
    mobileFilterBodyLocked = false;
    window.scrollTo(0, mobileFilterScrollY);
  }
  if(restoreFocus && wasOpen) document.getElementById("homeMobileFilterOpen")?.focus();
}

function updateMobileFilterSummary(){
  const verificationTypes = new Set(["certifiedPreOwned", "accidentFree", "roadworthyCertified"]);
  const activeTypes = new Set(searchTokens.filter(token => token.type !== "smartQuery").map(token => {
    if(token.type === "oneOwner") return "owners";
    if(verificationTypes.has(token.type)) return "verification";
    return token.type;
  }));
  const count = activeTypes.size;
  const text = count ? `${count} filter ${count === 1 ? "category" : "categories"} selected` : "No filters selected";
  const summary = document.getElementById("homeMobileFilterSummary");
  if(summary) summary.textContent = text;
  const activeTokens = document.getElementById("homeMobileActiveTokens");
  if(activeTokens) activeTokens.classList.toggle("hidden", !searchTokens.length);
  const resultCount = document.getElementById("homeMobileResultCount");
  const heading = document.getElementById("previewHeading")?.textContent || "";
  const match = heading.match(/\(([\d,]+)\)/);
  if(resultCount) resultCount.textContent = match ? `${match[1]} vehicles` : "";
}

async function refreshHomepageQuickFilterOptions(){
  const inventory = await getHomepageInventory();
  for(const [type, id] of [["body", "qfBody"], ["fuel", "qfFuel"], ["trans", "qfTrans"], ["priceMax", "qfPrice"]]){
    const select = document.getElementById(id);
    if(!select) continue;
    const previous = select.value;
    const options = getHomepageInventoryOptions(inventory, type);
    const counts = getHomepageContextualCounts(inventory, searchTokens, type, options);
    select.replaceChildren(new Option("Any", ""));
    options.filter(option => (counts[String(option?.value ?? option)] || 0) > 0).forEach(raw => {
      const option = typeof raw === "object" ? raw : { value: raw, label: raw };
      const countLabel = type === "priceMax" ? ` (${counts[String(option.value)]})` : "";
      select.add(new Option(String(option.label || option.value) + countLabel, String(option.value)));
    });
    if([...select.options].some(option => option.value === previous)) select.value = previous;
  }
}

/* ==========================
BIND EVENTS
========================== */

function bindEvents(){
  const filterBtn = document.getElementById("filterBtn");
  const quickFilters = document.getElementById("quickFilters");
  const input = document.getElementById("q");
  const box = document.getElementById("suggestions");

  document.getElementById("go").onclick = submit;

  // Filter button toggles Quick Filters
  if(filterBtn && quickFilters) {
    filterBtn.onclick = (e) => {
      e.stopPropagation();
      const open = quickFilters.classList.contains("hidden");
      box?.classList.add("hidden");
      /* SINGLE ACTIVE FILTER CONTROL: opening Quick Filters closes
         any open capsule dropdown so only one control is ever open. */
      closeAllCapsules();
      if(open) quickFilters.classList.remove("hidden");
      else quickFilters.classList.add("hidden");
    };
  }

  // Quick filter changes take effect immediately
  ["qfBody","qfFuel","qfTrans","qfCondition","qfSeller","qfPrice"].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.addEventListener("change", () => applyQuickFilter(id));
  });

  // Clear Filters (all three buttons reuse the SAME existing clearAll())
  document.getElementById("clearAllBtn")?.addEventListener("click", clearAll);
  document.getElementById("chipsClearBtn")?.addEventListener("click", clearAll);

  // Visible "Clear Filters" inside the homepage preview results header ?
  // reuses the SAME existing clearAll() reset logic (no duplicate state).
  document.getElementById("previewClearBtn")?.addEventListener("click", clearAll);

  // PHASE 4.6 ? "View All": navigate to /browse carrying the EXACT same
  // active token state via the EXISTING navigateToBrowseWithTokens()
  // serializer. Pure navigation; no new filtering/serialization logic.
  document.getElementById("previewViewAllBtn")?.addEventListener("click", () => {
    if(searchTokens.length) navigateToBrowseWithTokens();
  });

  // PHASE 3B ? LIST / GRID view switcher for the homepage preview.
  // Presentation only: the same results and vehicle cards are reused
  // for both views; this only toggles the container presentation mode.
  const previewViewToggle = document.getElementById("previewViewToggle");
  const previewViewButtons = previewViewToggle ? Array.from(previewViewToggle.querySelectorAll(".preview-view-btn")) : [];
  previewViewButtons.forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const view = btn.getAttribute("data-view");
      if(view) setPreviewView(view);
    });
  });

  // Click outside closes dropdowns
  document.addEventListener("click", (e) => {
    if(quickFilters && !quickFilters.contains(e.target) && e.target.id !== "filterBtn") quickFilters.classList.add("hidden");
    if(box && !box.contains(e.target) && e.target.id !== "q") { box.classList.add("hidden"); activeIndex = -1; }
  });
  if(quickFilters) quickFilters.addEventListener("click", e => e.stopPropagation());
  if(box) {
    box.addEventListener("mouseenter", () => isMouseOver = true);
    box.addEventListener("mouseleave", () => isMouseOver = false);
  }

  // Focus
  input?.addEventListener("focus", () => { if(!searchTokens.length) runLightSuggestions(""); });

  // Keyboard
  input?.addEventListener("keydown", (e) => {
    if(e.key === "Backspace" && !input.value && searchTokens.length) {
      e.preventDefault(); searchTokens.pop(); renderTokens(); updatePreview(); return;
    }
    if(!suggestionItems.length) return;
    if(e.key === "ArrowDown") { e.preventDefault(); activeIndex = (activeIndex + 1) % suggestionItems.length; updateActiveItem(); }
    if(e.key === "ArrowUp") { e.preventDefault(); activeIndex = (activeIndex - 1 + suggestionItems.length) % suggestionItems.length; updateActiveItem(); }
    /* TAB AUTOCOMPLETE (additive): Tab completes the highlighted (or
       first) suggestion INTO the input without applying it. Enter (or a
       click) still performs the actual apply through the EXISTING
       handleSuggestionClick ? applySmartPhrase pipeline. Plain-Enter
       search behaviour with no active suggestion is untouched. */
    if(e.key === "Tab") {
      e.preventDefault();
      if(activeIndex < 0) { activeIndex = 0; updateActiveItem(); }
      const label = suggestionItems[activeIndex]?.querySelector(".font-medium")?.textContent?.trim();
      if(label && input) input.value = label;
      return;
    }
    if(e.key === "Enter" && activeIndex >= 0) { e.preventDefault(); suggestionItems[activeIndex].click(); return; }
    if(e.key === "Enter") submit();
    if(e.key === "Escape") box?.classList.add("hidden");
  });

  // Input
  input?.addEventListener("input", () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      activeIndex = -1;
      runLightSuggestions(input.value.trim());
    }, 100); // faster debounce for instant feel
  });
}

function applyQuickFilter(id) {
  const map = {
    qfBody: { type: "body", el: "qfBody" },
    qfFuel: { type: "fuel", el: "qfFuel" },
    qfTrans: { type: "trans", el: "qfTrans" },
    qfCondition: { type: "condition", el: "qfCondition" },
    qfSeller: { type: "seller", el: "qfSeller" },
    qfPrice: { type: "priceMax", el: "qfPrice" }
  };
  const m = map[id];
  if(!m) return;
  const val = document.getElementById(m.el)?.value;
  if(!val) { searchTokens = searchTokens.filter(t => t.type !== m.type); renderTokens(); updatePreview(); return; }
  
  searchTokens = searchTokens.filter(t => t.type !== m.type);
  const labels = { body: val, fuel: val, trans: val, condition: val === "new" ? "New" : "Pre-Owned", seller: val === "dealer" ? "Dealer" : "Private", priceMax: "Up to R" + Number(val).toLocaleString() };
  searchTokens.push({ type: m.type, value: val, label: labels[m.type] || val });
  renderTokens();
  updatePreview();
}

function clearAll() {
  searchTokens = [];
  renderTokens();
  ["qfBody","qfFuel","qfTrans","qfCondition","qfSeller","qfPrice"].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.value = "";
  });
  const input = document.getElementById("q");
  if(input) input.value = "";
  updatePreview();
}

function updateActiveItem(){
  suggestionItems.forEach(el => el.classList.remove("active-suggestion", "bg-slate-100"));
  if(activeIndex >= 0) {
    suggestionItems[activeIndex]?.classList.add("active-suggestion", "bg-slate-100");
    suggestionItems[activeIndex]?.scrollIntoView({ block: "nearest" });
  }
}

function highlight(text, query){
  if(!query) return text;
  try {
    const r = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "ig");
    return text.replace(r, `<span class="text-[#E48A2F] font-bold">$1</span>`);
  } catch(e) { return text; }
}

function getCategoryLabel(type) {
  const ft = FILTER_TYPES[type];
  if(ft) return ft.label;
  const bf = BOOLEAN_FLAGS.find(b => b.type === type);
  if(bf) return bf.label;
  if(type === "priceMax") return "Price";
  if(type === "oneOwner") return "Owners";
  if(type === "smart") return "Smart Search";
  return type;
}

function getCount(type, value) {
  const key = type + ":" + value;
  return vehicleCountCache[key];
}

/* ==========================
INSTANT LOCAL VALUES (always available, cached)
========================== */

async function getLocalFilterValues(query) {
  const q = query.toLowerCase().trim();
  if(!q || q.length < 1) return [];
  const results = [];
  const seen = new Set();

  // Catalog makes (authoritative, loaded via initializeCatalog in init())
  let catalogMakes = [];
  try { catalogMakes = await getMakes(); } catch(e) { catalogMakes = []; }

  // Makes - prefix first, then contains
  MAKES.forEach(m => {
    const ml = m.toLowerCase();
    if(ml.startsWith(q) && !seen.has("make:" + m)) { seen.add("make:" + m); results.push({ type: "make", value: m, label: m }); }
  });
  catalogMakes.forEach(m => {
    const ml = m.toLowerCase();
    if(ml.startsWith(q) && !seen.has("make:" + m)) { seen.add("make:" + m); results.push({ type: "make", value: m, label: m }); }
  });
  MAKES.forEach(m => {
    const ml = m.toLowerCase();
    if(ml.includes(q) && !ml.startsWith(q) && !seen.has("make:" + m)) { seen.add("make:" + m); results.push({ type: "make", value: m, label: m }); }
  });
  catalogMakes.forEach(m => {
    const ml = m.toLowerCase();
    if(ml.includes(q) && !ml.startsWith(q) && !seen.has("make:" + m)) { seen.add("make:" + m); results.push({ type: "make", value: m, label: m }); }
  });

  // Models
  for(const make of MAKES) {
    const models = MODELS[make] || [];
    models.forEach(m => {
      const ml = m.toLowerCase();
      if(ml.startsWith(q) && !seen.has("model:" + m)) { seen.add("model:" + m); results.push({ type: "model", value: m, label: m }); }
    });
  }
  // Catalog models for each catalog make (authoritative)
  for(const make of catalogMakes) {
    let catalogModels = [];
    try { catalogModels = await getModels(make); } catch(e) { catalogModels = []; }
    catalogModels.forEach(m => {
      const ml = m.toLowerCase();
      if(ml.startsWith(q) && !seen.has("model:" + m)) { seen.add("model:" + m); results.push({ type: "model", value: m, label: m }); }
    });
  }
  for(const make of MAKES) {
    const models = MODELS[make] || [];
    models.forEach(m => {
      const ml = m.toLowerCase();
      if(ml.includes(q) && !ml.startsWith(q) && !seen.has("model:" + m)) { seen.add("model:" + m); results.push({ type: "model", value: m, label: m }); }
    });
  }
  // Catalog models - contains pass (prefix already handled above)
  for(const make of catalogMakes) {
    let catalogModels = [];
    try { catalogModels = await getModels(make); } catch(e) { catalogModels = []; }
    catalogModels.forEach(m => {
      const ml = m.toLowerCase();
      if(ml.includes(q) && !ml.startsWith(q) && !seen.has("model:" + m)) { seen.add("model:" + m); results.push({ type: "model", value: m, label: m }); }
    });
  }

  // Body types
  const bodyTypes = ["SUV","Sedan","Hatchback","Bakkie","Coupe","Convertible","Wagon","MPV","Van","Crossover","Double Cab","Single Cab","Light Truck","Bus","Motorhome","Camper"];
  bodyTypes.forEach(t => { if(t.toLowerCase().includes(q) && !seen.has("body:" + t)) { seen.add("body:" + t); results.push({ type: "body", value: t, label: t }); } });

  // Fuel
  ["Petrol","Diesel","Hybrid","Plug-In Hybrid","Electric"].forEach(t => { if(t.toLowerCase().includes(q) && !seen.has("fuel:" + t)) { seen.add("fuel:" + t); results.push({ type: "fuel", value: t, label: t }); } });

  // Transmission
  ["Automatic","Manual"].forEach(t => { if(t.toLowerCase().includes(q) && !seen.has("trans:" + t)) { seen.add("trans:" + t); results.push({ type: "trans", value: t, label: t }); } });

  // Drive
  ["FWD","RWD","AWD","4x4","4WD"].forEach(t => { if(t.toLowerCase().includes(q) && !seen.has("drive:" + t)) { seen.add("drive:" + t); results.push({ type: "drive", value: t === "4x4" || t === "4WD" ? "AWD" : t, label: t }); } });

  // Colours
  ["White","Black","Silver","Grey","Blue","Red","Green","Brown","Beige","Orange","Yellow","Gold","Purple","Maroon","Navy"].forEach(t => {
    if(t.toLowerCase().includes(q) && !seen.has("colour:" + t)) { seen.add("colour:" + t); results.push({ type: "colour", value: t, label: t }); }
  });

  // Provinces
  ["Gauteng","Western Cape","KwaZulu-Natal","Eastern Cape","Free State","Limpopo","Mpumalanga","North West","Northern Cape"].forEach(t => {
    if(t.toLowerCase().includes(q) && !seen.has("province:" + t)) { seen.add("province:" + t); results.push({ type: "province", value: t, label: t }); }
  });

  // Condition
  ["New","Pre-Owned"].forEach(t => { if(t.toLowerCase().includes(q) && !seen.has("condition:" + t)) { seen.add("condition:" + t); results.push({ type: "condition", value: t.toLowerCase() === "pre-owned" ? "pre-owned" : t.toLowerCase(), label: t }); } });

  // Seller
  ["Dealer","Private"].forEach(t => { if(t.toLowerCase().includes(q) && !seen.has("seller:" + t)) { seen.add("seller:" + t); results.push({ type: "seller", value: t.toLowerCase(), label: t }); } });

  // Cab configs
  ["Single Cab","Extended Cab","Double Cab","Crew Cab"].forEach(t => { if(t.toLowerCase().includes(q) && !seen.has("cabConfiguration:" + t)) { seen.add("cabConfiguration:" + t); results.push({ type: "cabConfiguration", value: t, label: t }); } });

  // Vehicle types
  ["Passenger Vehicle","Commercial Vehicle","Motorcycle","Quad Bike","ATV","Caravan","Trailer","Boat"].forEach(t => { if(t.toLowerCase().includes(q) && !seen.has("vehicleType:" + t)) { seen.add("vehicleType:" + t); results.push({ type: "vehicleType", value: t, label: t }); } });

  // Years
  for(let y = 2025; y >= 2000; y--) { const ys = String(y); if(ys.includes(q) && !seen.has("year:" + ys)) { seen.add("year:" + ys); results.push({ type: "year", value: ys, label: ys }); } }

  // Seats
  ["2","4","5","7","8","9+"].forEach(t => { if(t.includes(q) && !seen.has("seats:" + t)) { seen.add("seats:" + t); results.push({ type: "seats", value: t, label: t + " Seats" }); } });

  // Boolean flags
  BOOLEAN_FLAGS.forEach(flag => { if(flag.keywords.some(k => k.includes(q) || q.includes(k))) { if(!seen.has("flag:" + flag.type)) { seen.add("flag:" + flag.type); results.push({ type: flag.type, value: flag.value || "true", label: flag.label }); } } });

  return results.slice(0, 30);
}

/* ==========================
RUN SUGGESTIONS (instant, uses local cache first)
========================== */

async function runLightSuggestions(query) {
  const box = document.getElementById("suggestions");
  if(!box) return;

  /* SINGLE ACTIVE FILTER CONTROL: typing/focusing the search input
     closes any open capsule dropdown (and vice versa) so only one
     filter interaction is ever visible at a time. */
  closeAllCapsules();

  /* ?? SMART INTENT SUGGESTIONS (local, instant, ADDITIVE)
     Generated from the shared intent layer (js/searchIntent.js)
     using the cached catalog makes. The existing local filter
     suggestions below remain completely untouched. */
  let catalogMakes = [];
  try { catalogMakes = await getMakes(); } catch(e) { catalogMakes = []; }
  const smart = getSmartSuggestions(query || "", { makes: catalogMakes });

  if(!query || query.length < 1) {
    /* Focus with empty input now shows popular smart searches
       (previously the dropdown stayed hidden) */
    if(!smart.length) { box.classList.add("hidden"); box.innerHTML = ""; suggestionItems = []; return; }
    renderSuggestionRows(box, smart.slice(0, 6), "");
    return;
  }

  // Use local data first for INSTANT results, upgrade with async if possible
  let predictions = await getLocalFilterValues(query);

  /* Merge: smart suggestions first, then the existing local values
     (deduped by label). No existing suggestion is removed. */
  const merged = [...smart];
  const seenLabels = new Set(smart.map(s => String(s.label).toLowerCase()));
  predictions.forEach(p => {
    if(!seenLabels.has(String(p.label).toLowerCase())) {
      seenLabels.add(String(p.label).toLowerCase());
      merged.push(p);
    }
  });

  if(!merged.length) { box.classList.add("hidden"); box.innerHTML = ""; suggestionItems = []; return; }

  renderSuggestionRows(box, merged, query);
}

/* Row rendering extracted verbatim from the previous inline block so
   both smart and existing suggestions share identical markup. */
function renderSuggestionRows(box, items, query){
  let html = `<div class="py-1">`;
  items.forEach(item => {
    const cat = item.type === "smart" ? "Smart Search" : getCategoryLabel(item.type);
    const count = getCount(item.type, item.value);
    const countStr = count ? ` ? ${count} vehicles` : "";
    const extra = (item.type === "smart" && item.sublabel) ? ` - ${item.sublabel}` : "";
    html += `
    <div data-suggestion class="flex items-center gap-3 px-4 py-2.5 cursor-pointer text-[14px] text-[#081120] font-medium hover:bg-[#eef3f9] transition-colors border-b border-slate-100 last:border-b-0"
    onclick="handleSuggestionClick('${item.type}', '${String(item.value).replace(/'/g, "\\'")}', '${String(item.label).replace(/'/g, "\\'")}')">
      <div class="flex-1 min-w-0">
        <div class="font-medium">${highlight(item.label, query)}</div>
        <div class="text-[11px] text-slate-400 font-normal">${cat}${extra}${countStr}</div>
      </div>
    </div>`;
  });
  html += `</div>`;

  box.innerHTML = html;
  box.classList.remove("hidden");
  suggestionItems = Array.from(box.querySelectorAll("[data-suggestion]"));
  suggestionItems.forEach((el, idx) => {
    el.onmouseenter = () => { if(isMouseOver) { activeIndex = idx; updateActiveItem(); } };
  });
}

/* ==========================
HANDLE SUGGESTION CLICK
========================== */

/* Shared single-select token logic ? used by autocomplete suggestions
   and by the Phase 20 homepage filter capsules. */
function addFilterToken(type, value, label) {
  const ft = FILTER_TYPES[type];
  if(ft && ft.singleSelect) searchTokens = searchTokens.filter(t => t.type !== type);
  const bf = BOOLEAN_FLAGS.find(b => b.type === type);
  if(bf) searchTokens = searchTokens.filter(t => t.type !== type);
  const singleTypes = ["seats","oneOwner","year","variant","vehicleType","cabConfiguration","priceMax","colour","owners","verification"];
  if(singleTypes.includes(type)) searchTokens = searchTokens.filter(t => t.type !== type);

  searchTokens.push({ type, value, label });
  renderTokens();
  updatePreview();
}

window.handleSuggestionClick = function(type, value, label) {
  if(type === "smart") { applySmartPhrase(value); return; }
  addFilterToken(type, value, label);
  const input = document.getElementById("q");
  if(input) input.value = "";
  const box = document.getElementById("suggestions");
  if(box) { box.classList.add("hidden"); box.innerHTML = ""; }
  if(input) input.focus();
};

/* ?? SMART PHRASE APPLICATION (ADDITIVE)
   A clicked intelligent suggestion is executed through the
   EXISTING machinery only:
   ? phrases mapping onto single-value filters become the
     existing filter capsules/tokens (with live preview)
   ? range/around-price or preference-only phrases go through
     submit(), which routes them via mapToBrowseFilters into
     the existing Browse pipeline */
function intentToHomeTokens(intent){
  const T = [];
  const add = (type, value, label) => T.push({ type, value, label });
  if(intent.make) add("make", intent.make, intent.make);
  if(intent.model) add("model", intent.model, intent.model);
  if(intent.bodyType) add("body", intent.bodyType, intent.bodyType);
  if(intent.fuel) add("fuel", intent.fuel, intent.fuel);
  if(intent.transmission) add("trans", intent.transmission, intent.transmission);
  if(intent.drive) add("drive", intent.drive, intent.drive);
  if(intent.condition) add("condition", intent.condition, intent.condition === "new" ? "New" : "Pre-Owned");
  if(intent.seller) add("seller", intent.seller, intent.seller === "dealer" ? "Dealer" : "Private");
  if(intent.yearFrom) add("year", String(intent.yearFrom), String(intent.yearFrom));
  /* PHASE 2 FIX (additive): seats / mileage / location intents now
     become the existing chips + homepage preview filters instead of
     falling through to a Browse navigation. */
  if(intent.seatsMin) add("seats", String(intent.seatsMin), intent.seatsMin + " Seats");
  if(intent.mileageMax != null) add("mileage", String(intent.mileageMax), "Under " + Number(intent.mileageMax).toLocaleString() + " km");
  if(intent.city) add("city", intent.city, intent.city);
  if(intent.province) add("province", intent.province, intent.province);
  if(intent.price && intent.price.kind === "max"){
    add("priceMax", String(intent.price.max), "Under R" + Number(intent.price.max).toLocaleString());
  }
  const F = intent.flags || {};
  const flagMap = {
    warrantyIncluded: "Warranty",
    certifiedPreOwned: "Certified",
    accidentFree: "Accident Free",
    roadworthyCertified: "Roadworthy",
    featured: "Featured",
    special: "Specials",
    priceNegotiable: "Best Value",
    fastCharge: "Fast Charging",
    financeAvailable: "Finance",
    commercialVehicle: "Commercial",
    evOnly: "Electric",
    servicePlanIncluded: "Service Plan",
    maintenancePlanIncluded: "Maintenance Plan",
    fullServiceHistory: "FSH"
  };
  Object.keys(flagMap).forEach(t => { if(F[t]) add(t, "true", flagMap[t]); });
  if(F.oneOwner || F.owners === "1") add("oneOwner", "1", "One Owner");
  if(F.ownershipVerified) add("verification", "ownershipVerified", "Ownership Verified");
  return T;
}

function hideSuggestionsBox(){
  const box = document.getElementById("suggestions");
  if(box){ box.classList.add("hidden"); box.innerHTML = ""; }
  activeIndex = -1;
  suggestionItems = [];
}

/* PHASE 2 FIX: A recognized Smart Search phrase now ALWAYS stays on
   the homepage. Hard-filter parts become existing chips/tokens; soft
   parts (ranking preferences, around-price bands, engine-size
   targets) ride along as a "smartQuery" chip that updatePreview()
   feeds through mapToBrowseFilters ? the same existing pipeline ?
   for homepage preview results. No /browse navigation occurs. */
function intentHasHardTokens(intent){
  return !!(intent.make || intent.model || intent.bodyType || intent.fuel ||
    intent.transmission || intent.drive || intent.condition || intent.seller ||
    intent.yearFrom || intent.seatsMin ||
    (intent.price && intent.price.kind === "max") ||
    intent.mileageMax != null || intent.city || intent.province ||
    Object.values(intent.flags || {}).some(Boolean));
}

function intentIsRecognized(intent){
  if(!intent) return false;
  if(intentHasHardTokens(intent)) return true;
  const F = intent.flags || {};
  if(Object.keys(F).length && Object.values(F).some(Boolean)) return true;
  const P = intent.preferences || {};
  if(Object.keys(P).length && Object.values(P).some(Boolean)) return true;
  return !!(intent.price || intent.finance || intent.engineCc != null);
}

function dedupeTokens(list){
  /* ONE source of truth: never allow two chips with the same
     type+value or the same visible label. */
  const seen = new Set();
  return list.filter(t => {
    const k1 = t.type + "::" + String(t.value).toLowerCase();
    const k2 = "label::" + String(t.label).toLowerCase();
    if(seen.has(k1) || seen.has(k2)) return false;
    seen.add(k1); seen.add(k2);
    return true;
  });
}

function applySmartPhrase(phrase){
  if(!phrase) return;
  const intent = parseSearchIntent(phrase);
  const tokens = dedupeTokens(intentToHomeTokens(intent));

  /* DUPLICATE-CHIP PREVENTION:
     A smart phrase is an INPUT METHOD, not a second independent
     filter. Its hard-filter parts REPLACE any existing chips of the
     same filter type, and the natural-language sentence itself is
     NEVER retained as a redundant chip once concrete filters
     represent its intent. The smartQuery chip is kept ONLY for
     pure soft/ranking phrases that produce no hard tokens at all
     (around-price bands, finance targets, engine-size targets,
     ranking-only wording) because updatePreview()/mapToBrowseFilters
     requires it to function ? the existing architecture's one
     exception. */
  searchTokens = searchTokens.filter(t => t.type !== "smartQuery");
  const types = new Set(tokens.map(t => t.type));
  searchTokens = searchTokens.filter(t => !types.has(t.type));
  searchTokens.push(...tokens);

  if(tokens.length === 0){
    searchTokens.push({ type: "smartQuery", value: phrase, label: phrase });
  }

  renderTokens();
  const input = document.getElementById("q");
  if(input){ input.value = ""; input.focus(); }
  hideSuggestionsBox();
  updatePreview();
}

/* ==========================
PHASE 20: CAPSULE DROPDOWN ENGINE
Dropdown panels are portalled to <body> while open so they are
never clipped by the hero/card overflow containers, and are
positioned from the live capsule rect so they stay visually
attached to the capsule that opened them.
========================== */

function renderCapsuleButton(def){
  return `
    <div class="relative" data-capsule="${def.type}">
      <button id="hfcBtn-${def.type}" type="button" aria-expanded="false" onclick="toggleHomeCapsule('${def.type}')"
class="hfc-btn inline-flex items-center gap-1 max-w-[170px] px-2.5 py-1 rounded-full bg-white border border-slate-200 text-[12px] font-medium text-[#081120] hover:border-[#3B82F6] hover:text-[#3B82F6] transition-all">
        <span id="hfcLabel-${def.type}" class="truncate min-w-0">${def.label}</span>
        <svg id="hfcChev-${def.type}" class="w-3 h-3 shrink-0 transition-transform duration-200" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"/>
        </svg>
      </button>
    </div>`;
}

function renderViewMoreButton(){
  return `
    <button id="hfcViewMore" type="button" aria-label="View more filters" title="View More" onclick="navigate('/browse')"
class="hfc-view-btn inline-flex items-center gap-1 shrink-0 px-2.5 py-1 rounded-full bg-white border border-slate-200 text-[12px] font-semibold text-[#081120] hover:border-[#3B82F6] hover:text-[#3B82F6] hover:bg-[rgba(59,130,246,0.10)] transition-all">
      More
      <svg class="w-3 h-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"/>
      </svg>
    </button>`;
}

function refreshCapsules(){
  CAPSULE_DEFS.forEach(def => {
    const tok = getToken(def.type);
    const labelEl = document.getElementById("hfcLabel-" + def.type);
    const btn = document.getElementById("hfcBtn-" + def.type);
    if(!labelEl || !btn) return;
    if(tok){
      labelEl.textContent = tok.label || tok.value;
      btn.classList.add("hfc-active");
      btn.title = def.label + ": " + (tok.label || tok.value);
    } else {
      labelEl.textContent = def.label;
      btn.classList.remove("hfc-active");
      btn.title = def.label;
    }
  });
}

function ensureCapsuleDD(type){
  let dd = document.getElementById("hfcDD-" + type);
  if(dd) return dd;
  dd = document.createElement("div");
  dd.id = "hfcDD-" + type;
  dd.className = "hfc-dd hidden";
  document.body.appendChild(dd);
  return dd;
}

function positionCapsuleDD(dd, btn){
  const r = btn.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const isMake = dd.id === "hfcDD-make";
  // Use smaller fixed width with max viewport constraint, allow horizontal scroll for content
  const width = isMake ? Math.max(280, Math.min(380, vw - 32)) : Math.max(200, Math.min(240, vw - 32));
  dd.style.width = width + "px";
  dd.style.position = "fixed";
  dd.style.zIndex = "80";
  // Calculate left position, ensuring dropdown stays within viewport with small margin
  let left = r.left;
  if(left + width > vw - 8) left = Math.max(8, vw - 8 - width);
  if(left < 8) left = 8;
  dd.style.left = Math.round(left) + "px";
  // Use fixed top with viewport height check, account for mobile address bar
  let top = r.bottom + 6;
  const dh = dd.offsetHeight || 0;
  if(dh && top + dh > vh - 8) top = Math.max(8, r.top - dh - 6);
  dd.style.top = Math.round(top) + "px";
  // If dropdown would be too tall for viewport, position above the button instead
  if(dh && top + dh > vh - 8) {
    dd.style.top = Math.round(r.top - dh - 6) + "px";
    dd.style.bottom = "auto";
  }
}

async function loadCapsuleOptions(type){
  const inventory = await getHomepageInventory();
  const options = getHomepageInventoryOptions(inventory, type);
  const counts = getHomepageContextualCounts(inventory, searchTokens, type, options);
  const availableOptions = options.filter(option => (counts[String(option?.value ?? option)] || 0) > 0);
  if(type === "make"){
    const values = availableOptions;
    capsuleCache.makes = values;
    return { options: values, counts, emptyMsg: "No makes available yet" };
  }
  if(type === "model"){
    const makeTok = getToken("make");
    if(!makeTok) return { needsMake: true, options: [], emptyMsg: "" };
    const makes = String(makeTok.value).split(",").map(v=>v.trim().toLowerCase()).filter(Boolean);
    const modelOptions = availableOptions.filter(model => inventory.some(v => makes.some(mk => String(v.make || "").toLowerCase().includes(mk)) && v.model === model));
    return { options: modelOptions, counts: Object.fromEntries(modelOptions.map(v => [v, counts[v]])), emptyMsg: "No models found for this make" };
  }
  if(["body", "fuel", "trans", "owners", "verification", "year", "priceMax"].includes(type))
    return { options: availableOptions, counts, emptyMsg: "No options available" };
  return { options: [], emptyMsg: "No options available" };
}

/* Options and the Clear row are built with DOM APIs + textContent so
   catalog values of any shape are rendered safely (no string escaping). */
function renderCapsuleOptions(type, options, emptyMsg, counts){
  const dd = document.getElementById("hfcDD-" + type);
  if(!dd) return;
  const current = getToken(type);
  dd.innerHTML = "";

  if(current){
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "hfc-clear";
    const clearLabel = document.createElement("span");
    clearLabel.textContent = "Clear \u201C" + (current.label || current.value) + "\u201D";
    const clearX = document.createElement("span");
    clearX.textContent = "\u00D7";
    clearBtn.append(clearLabel, clearX);
    clearBtn.addEventListener("click", () => window.clearHomeCapsule(type));
    dd.appendChild(clearBtn);
  }

  if(!options || !options.length){
    const empty = document.createElement("div");
    empty.className = "hfc-empty";
    empty.textContent = emptyMsg || "No options available";
    dd.appendChild(empty);
    return;
  }

  const list = document.createElement("div");
  list.className = "hfc-list";
  options.forEach(rawOpt => {
    const opt = (typeof rawOpt === "object" && rawOpt !== null) ? rawOpt : { value: rawOpt, label: String(rawOpt) };
    const optValue = String(opt.value);
    const optLabelText = String(opt.label || opt.value);
    const sel = !!(current && current.value === optValue);
    const optBtn = document.createElement("button");
    optBtn.type = "button";
    optBtn.className = "hfc-opt" + (sel ? " hfc-selected" : "");
    const optLabel = document.createElement("span");
    optLabel.className = "hfc-opt-label";
    optLabel.textContent = optLabelText;
    optBtn.appendChild(optLabel);
    if(counts && Number.isFinite(Number(counts[optValue]))) {
      const count = document.createElement("span");
      count.className = "hfc-make-count";
      count.textContent = `(${counts[optValue]})`;
      optBtn.appendChild(count);
    }
    if(sel){
      optBtn.insertAdjacentHTML("beforeend", '<svg class="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"/></svg>');
    }
    optBtn.addEventListener("click", () => window.selectHomeCapsuleValue(type, optValue, optLabelText));
    list.appendChild(optBtn);
  });
  dd.appendChild(list);
}

function renderMakeCapsule(dd, result){
  const options = (result.options || []).slice().sort((a,b)=>String(a).localeCompare(String(b)));
  const counts = result.counts || {};
  const current = getToken("make");
  let selected = new Set(current ? String(current.value).split(",").map(v=>v.trim()).filter(Boolean) : []);
  let query = "";

  dd.innerHTML = "";

  const wrap = document.createElement("div");
  wrap.className = "hfc-make-wrap";

  // Search
  const search = document.createElement("input");
  search.type = "text";
  search.placeholder = "Search makes...";
  search.className = "hfc-make-search";
  search.addEventListener("input", () => { query = search.value; renderList(); });
  search.addEventListener("keydown", (e) => { if(e.key === "Enter") e.preventDefault(); });
  wrap.appendChild(search);

  // Any row
  const anyRow = document.createElement("label");
  anyRow.className = "hfc-make-row";
  const anyCb = document.createElement("input");
  anyCb.type = "checkbox";
  anyCb.checked = false;
  anyCb.addEventListener("change", () => {
    if(anyCb.checked){ selected = new Set(options); }
    else { selected.clear(); }
    renderList();
  });
  const anyLabel = document.createElement("span");
  anyLabel.textContent = "All";
  const anyCount = document.createElement("span");
  anyCount.className = "hfc-make-count";
  anyCount.textContent = "";
  anyRow.append(anyCb, anyLabel, anyCount);
  wrap.appendChild(anyRow);

  const list = document.createElement("div");
  list.className = "hfc-make-list";
  wrap.appendChild(list);

  function renderList(){
    list.innerHTML = "";
    const q = query.toLowerCase().trim();
    let filtered = options;
    if(q) filtered = options.filter(m => String(m).toLowerCase().includes(q));
    if(!filtered.length){
      const empty = document.createElement("div");
      empty.className = "hfc-empty";
      empty.textContent = "No makes match";
      list.appendChild(empty);
      return;
    }
    filtered.forEach(m => {
      const mv = String(m);
      const row = document.createElement("label");
      row.className = "hfc-make-row";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selected.has(mv);
      cb.addEventListener("change", () => {
        if(cb.checked){ selected.add(mv); }
        else { selected.delete(mv); }
        anyCb.checked = (selected.size === options.length && options.length > 0);
        renderList();
      });
      const name = document.createElement("span");
      name.textContent = mv;
      const cnt = document.createElement("span");
      cnt.className = "hfc-make-count";
      cnt.textContent = `(${counts[mv] || 0})`;
      row.append(cb, name, cnt);
      list.appendChild(row);
    });
    anyCb.checked = (selected.size === options.length && options.length > 0);
  }
  renderList();

  // Actions
  const actions = document.createElement("div");
  actions.className = "hfc-make-actions";
  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.textContent = "Reset";
  resetBtn.className = "hfc-clear";
  resetBtn.addEventListener("click", () => { selected.clear(); renderList(); if(typeof removeTokenType === "function"){ removeTokenType("make"); removeTokenType("model"); } });
  const applyBtn = document.createElement("button");
  applyBtn.type = "button";
  applyBtn.textContent = "Apply";
  applyBtn.className = "hfc-opt hfc-selected";
  applyBtn.addEventListener("click", async () => {
    if(selected.size){
const vals = [...selected];
      await window.selectHomeCapsuleValue("make", vals.join(","), vals.join(", "));
    } else {
      if(typeof removeTokenType === "function"){ removeTokenType("make"); removeTokenType("model"); }
    }
    closeAllCapsules();
  });
  actions.append(resetBtn, applyBtn);
  wrap.appendChild(actions);

  dd.appendChild(wrap);
}


function renderBodyCapsule(dd, result){
  const options = (result.options || []).slice().sort((a,b)=>String(a).localeCompare(String(b)));
  const counts = result.counts || {};
  const current = getToken("body");
  let selected = new Set(current ? String(current.value).split(",").map(v=>v.trim()).filter(Boolean) : []);
  let query = "";

  dd.innerHTML = "";
  const wrap = document.createElement("div");
  wrap.className = "hfc-make-wrap";

  const search = document.createElement("input");
  search.type = "text";
  search.placeholder = "Search body types...";
  search.className = "hfc-make-search";
  search.addEventListener("input", () => { query = search.value; renderList(); });
  search.addEventListener("keydown", (e) => { if(e.key === "Enter") e.preventDefault(); });
  wrap.appendChild(search);

  const anyRow = document.createElement("label");
  anyRow.className = "hfc-make-row";
  const anyCb = document.createElement("input");
  anyCb.type = "checkbox";
  anyCb.checked = false;
  anyCb.addEventListener("change", () => {
    if(anyCb.checked){ selected = new Set(options); }
    else { selected.clear(); }
    renderList();
  });
  const anyLabel = document.createElement("span");
  anyLabel.textContent = "All";
  const anyCount = document.createElement("span");
  anyCount.className = "hfc-make-count";
  anyCount.textContent = "";
  anyRow.append(anyCb, anyLabel, anyCount);
  wrap.appendChild(anyRow);

  const list = document.createElement("div");
  list.className = "hfc-make-list";
  wrap.appendChild(list);

  function renderList(){
    list.innerHTML = "";
    const q = query.toLowerCase().trim();
    let filtered = options;
    if(q) filtered = options.filter(m => String(m).toLowerCase().includes(q));
    if(!filtered.length){
      const empty = document.createElement("div");
      empty.className = "hfc-empty";
      empty.textContent = "No body types match";
      list.appendChild(empty);
      return;
    }
    filtered.forEach(m => {
      const mv = String(m);
      const row = document.createElement("label");
      row.className = "hfc-make-row";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selected.has(mv);
      cb.addEventListener("change", () => {
        if(cb.checked){ selected.add(mv); }
        else { selected.delete(mv); }
        anyCb.checked = (selected.size === options.length && options.length > 0);
        renderList();
      });
      const name = document.createElement("span");
      name.textContent = mv;
      const cnt = document.createElement("span");
      cnt.className = "hfc-make-count";
      cnt.textContent = `(${counts[mv] || 0})`;
      row.append(cb, name, cnt);
      list.appendChild(row);
    });
    anyCb.checked = (selected.size === options.length && options.length > 0);
  }
  renderList();

  const actions = document.createElement("div");
  actions.className = "hfc-make-actions";
  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.textContent = "Reset";
  resetBtn.className = "hfc-clear";
  resetBtn.addEventListener("click", () => { selected.clear(); renderList(); if(typeof removeTokenType === "function"){ removeTokenType("body"); } });
  const applyBtn = document.createElement("button");
  applyBtn.type = "button";
  applyBtn.textContent = "Apply";
  applyBtn.className = "hfc-opt hfc-selected";
  applyBtn.addEventListener("click", async () => {
    if(selected.size){
      const vals = [...selected];
      await window.selectHomeCapsuleValue("body", vals.join(","), vals.join(", "));
    } else {
      if(typeof removeTokenType === "function"){ removeTokenType("body"); }
    }
    closeAllCapsules();
  });
  actions.append(resetBtn, applyBtn);
  wrap.appendChild(actions);

  dd.appendChild(wrap);
}


async function openCapsuleDropdown(type){
  closeAllCapsules();
  const btn = document.getElementById("hfcBtn-" + type);
  if(!btn) return;
  const dd = ensureCapsuleDD(type);
  openCapsule = type;
  btn.classList.add("hfc-open");
  btn.setAttribute("aria-expanded", "true");
  btn.setAttribute("aria-controls", `hfcDD-${type}`);
  document.getElementById("hfcChev-" + type)?.classList.add("rotate-180");

  // Keep the rest of the search UI tidy while a capsule dropdown is open
  document.getElementById("suggestions")?.classList.add("hidden");
  document.getElementById("quickFilters")?.classList.add("hidden");

  dd.innerHTML = `<div class="hfc-loading">Loading\u2026</div>`;
  dd.classList.remove("hidden");
  positionCapsuleDD(dd, btn);

  try {
    const result = await loadCapsuleOptions(type);
    if(openCapsule !== type) return;
    if(result.needsMake){
      dd.innerHTML = `
        <div class="hfc-dd-head">
          <div class="hfc-dd-title">Select a Make first</div>
          <div class="hfc-dd-sub">Models are listed per manufacturer.</div>
          <button type="button" onclick="switchCapsule('make')" class="hfc-dd-link">Choose a Make &rarr;</button>
        </div>`;
    } else if(type === "make"){
      renderMakeCapsule(dd, result);
    } else if(type === "body"){
      renderBodyCapsule(dd, result);
    } else {
      renderCapsuleOptions(type, result.options, result.emptyMsg, result.counts);
    }
    positionCapsuleDD(dd, btn);
  } catch(err){
    console.error("Capsule options failed:", err);
    if(openCapsule !== type) return;
    dd.innerHTML = `<div class="hfc-empty">Couldn't load options</div>`;
    positionCapsuleDD(dd, btn);
  }
}

function closeAllCapsules(){
  /* SINGLE ACTIVE FILTER CONTROL: hide EVERY portalled dropdown panel
     and reset EVERY capsule button/chevron ? not just the one tracked
     in openCapsule ? so a stale dropdown can never remain visible. */
  document.querySelectorAll(".hfc-dd").forEach(dd => dd.classList.add("hidden"));
  CAPSULE_DEFS.forEach(def => {
    document.getElementById("hfcBtn-" + def.type)?.classList.remove("hfc-open");
    document.getElementById("hfcBtn-" + def.type)?.setAttribute("aria-expanded", "false");
    document.getElementById("hfcChev-" + def.type)?.classList.remove("rotate-180");
  });
  openCapsule = null;
}

function removeTokenType(type){
  searchTokens = searchTokens.filter(t => t.type !== type);
  renderTokens();
  updatePreview();
}

/* Make -> Model dependency: when the Make changes or is cleared,
   drop any Model selection that is no longer valid for that Make. */
async function enforceModelValidity(){
  const makeTok = getToken("make");
  const modelTok = getToken("model");
  if(!modelTok) return;
  if(!makeTok){ removeTokenType("model"); return; }
  const makes = String(makeTok.value).split(",").map(v=>v.trim()).filter(Boolean);
  if(!makes.length){ removeTokenType("model"); return; }
  try {
    const inventory = await getHomepageInventory();
    const models = inventory.filter(v => makes.some(mk => String(v.make || "").toLowerCase().includes(mk.toLowerCase()))).map(v => v.model).filter(Boolean);
    if(models.length && !models.includes(modelTok.value)) removeTokenType("model");
  } catch(e) { /* catalog unavailable ? keep existing selection */ }
}

window.toggleHomeCapsule = function(type){
  if(openCapsule === type){ closeAllCapsules(); return; }
  openCapsuleDropdown(type);
};

window.switchCapsule = function(type){
  openCapsuleDropdown(type);
};

window.selectHomeCapsuleValue = async function(type, value, label){
  addFilterToken(type, value, label || value);
  closeAllCapsules();
  if(type === "make") await enforceModelValidity();
};

window.clearHomeCapsule = function(type){
  removeTokenType(type);
  if(type === "make") removeTokenType("model");
  closeAllCapsules();
};

function bindCapsuleGlobalListeners(){
  if(capsuleGlobalListenersBound) return;
  capsuleGlobalListenersBound = true;
  // Click outside any capsule / dropdown closes the open dropdown
  document.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if(el && (el.closest("[data-capsule]") || el.closest(".hfc-dd"))) return;
    closeAllCapsules();
  });
  document.addEventListener("keydown", (e) => { if(e.key === "Escape") closeAllCapsules(); });
  window.addEventListener("resize", () => {
    // On mobile, showing the soft keyboard resizes the viewport. Do not
    // close an open capsule dropdown merely because the keyboard appeared;
    // outside-click, Escape, Apply and Reset still close it normally.
    if (openCapsule) return;
    closeAllCapsules();
  });
  // Scrolling the page closes the dropdown (scrolling INSIDE the
  // dropdown list is ignored so options can be browsed)
  window.addEventListener("scroll", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if(el && el.closest && el.closest(".hfc-dd")) return;
    closeAllCapsules();
  }, true);
}

/* ==========================
PREVIEW
========================== */

let previewRequestId = 0;

async function searchHomepagePreview(browseFilters){
  if(String(browseFilters.owners) !== "0")
    return searchVehicles(browseFilters, { limit: 8 });

  const branches = getHomepageOwnerNewPreviewBranches(browseFilters);
  const ownerZeroResult = await searchVehicles(branches.ownerZero, { limit: 8 });
  const newConditionResult = branches.conditionNew
    ? await searchVehicles(branches.conditionNew, { limit: 8 })
    : { data: [], count: 0 };
  const overlapResult = branches.overlap
    ? await searchVehicles(branches.overlap, { limit: 1 })
    : { count: 0 };

  return combineHomepageOwnerNewPreviewResults(ownerZeroResult, newConditionResult, overlapResult);
}

/* PHASE 3B ? LIST / GRID view switcher.
   Toggles the presentation class on #previewGrid and the active state
   of the segmented control. Uses the SAME rendered results for both
   views ? the search query, filters and data are never re-run here. */
function setPreviewView(view) {
  const mode = view === "grid" ? "grid" : "list";
  previewViewMode = mode;

  const grid = document.getElementById("previewGrid");
  const toggle = document.getElementById("previewViewToggle");
  if(grid) {
    grid.classList.remove("preview-list", "preview-grid");
    grid.classList.add(mode === "grid" ? "preview-grid" : "preview-list");
  }
  if(toggle) {
    toggle.querySelectorAll(".preview-view-btn").forEach(btn => {
      const active = btn.getAttribute("data-view") === mode;
      btn.classList.toggle("preview-view-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  }
}

async function updatePreview() {
  const preview = document.getElementById("homepagePreview");
  const grid = document.getElementById("previewGrid");
  const footer = document.getElementById("previewFooter");
  const heading = document.getElementById("previewHeading");
  if(!preview || !grid || !footer || !heading) return;
  if(!searchTokens.length) {
    preview.classList.add("hidden");
    /* Reset the preview back to its default empty state so stale
       results/chips never linger when filters are cleared. */
    grid.innerHTML = "";
    footer.innerHTML = "";
    heading.textContent = "Preview Results";
    /* PHASE 4.6: View All only makes sense with an active result set. */
    document.getElementById("previewViewAllBtn")?.classList.add("hidden");
    return;
  }

  preview.classList.remove("hidden");
  /* Initial skeleton state: shown while the preview query runs so the
     grid never displays an empty area. Replaced with real vehicle cards,
     the existing empty state, or the existing error state. */
  grid.innerHTML = renderVehicleCardSkeletons(4);
  footer.innerHTML = "";
  heading.textContent = "Preview Results";

  const currentRequest = ++previewRequestId;
  try {
    const filters = {};
    let smartQ = "";
    searchTokens.forEach(t => {
      if(t.type === "smartQuery"){ smartQ = t.value; return; }
      const ft = FILTER_TYPES[t.type];
      if(ft) {
        if(ft.urlParam === "seats") filters[ft.urlParam] = [t.value];
        else if(ft.urlParam === "yearFrom") filters.yearFrom = t.value;
        else filters[ft.urlParam] = t.value;
        return;
      }
      const bf = BOOLEAN_FLAGS.find(b => b.type === t.type);
      if(bf) { filters[bf.urlParam] = t.value || "true"; return; }
      if(t.type === "priceMax") { filters.priceMax = Number(t.value); return; }
      if(t.type === "oneOwner") { filters.owners = "1"; return; }
      if(t.type === "verification") { filters[t.value] = true; return; }
      if(t.type === "colour") { filters.colours = t.value; }
    });

    /* smartQuery chip: the existing adapter fully understands the
       natural-language phrase (preferences, around-price bands,
       engine-size targets, mileage ceilings, city/province?) and
       merges it under the hard token filters above. */
    const browseFilters = mapToBrowseFilters({ ...filters, ...(smartQ ? { q: smartQ } : {}) });
    const { data, count } = await searchHomepagePreview(browseFilters);
    if(currentRequest !== previewRequestId) return;

    heading.textContent = `Preview Results (${count || 0})`;

    /* PHASE 4.6: reveal the toolbar "View All" only when the preview is
       displaying real results for the active filters. */
    document.getElementById("previewViewAllBtn")?.classList.toggle("hidden", !(count > 0));

    if(!data || !data.length) {
      grid.innerHTML = `<div class="col-span-full text-center py-6"><p class="text-[14px] font-medium text-slate-400">No matching vehicles found</p><p class="text-[12px] text-slate-300 mt-1">Try changing one or more filters</p></div>`;
      footer.innerHTML = ""; return;
    }
    grid.innerHTML = data.slice(0, 8).map(v => renderVehicleCard(v, {
      actions: "browse",
      detailLevel: getCardDetailLevel()
    })).join("");
    if(count > 8) {
footer.innerHTML = `<button onclick="navigateToBrowseWithTokens()" class="text-[12px] font-medium text-[#3B82F6] hover:underline">View all ${count} matching vehicles ?</button>`;
    } else { footer.innerHTML = ""; }
  } catch(e) {
    console.error("Preview update failed:", e);
    if(currentRequest === previewRequestId){
      grid.innerHTML = `<div class="col-span-full text-center py-4 text-slate-400 text-sm">Error loading preview</div>`;
      document.getElementById("previewViewAllBtn")?.classList.add("hidden");
    }
  }
}

/* ==========================
LEGACY
========================== */

function saveRecentSearch(q){
  if(!q) return;
  let list = JSON.parse(localStorage.getItem("recentSearches") || "[]");
  list = list.filter(x => x.toLowerCase() !== q.toLowerCase());
  list.unshift(q);
  list = list.slice(0,6);
  localStorage.setItem("recentSearches", JSON.stringify(list));
}

function applyFinanceIntent(query){
  const intent = parseIntent(query);
  if(intent.affordableOnly) document.getElementById("affordableOnly").checked = true;
  if(intent.term) document.getElementById("term").value = intent.term;
  if(intent.interest) document.getElementById("interest").value = intent.interest;
}

function runAI(query){
  const box = document.getElementById("aiFeedback");
  const intent = parseIntent(query);
  let parts = [];
  if(intent.make) parts.push(intent.make);
  if(intent.body_type) parts.push(intent.body_type);
  if(intent.priceMax) parts.push("Under R " + intent.priceMax);
  if(box) box.innerText = parts.length ? "Searching: " + parts.join(" ? ") : "";
}

async function submit(){
  const q = document.getElementById("q")?.value?.trim() || "";

  /* Persist this search as local search behaviour so the homepage
     "Recommended For You" rail can reflect it for signed-out visitors
     (and it is deduped + re-ordered internally by saveRecentSearch).
     Recorded for BOTH recognized Smart Search phrases and legacy
     free-text searches. */
  if(q){ saveRecentSearch(q); }

  /* PHASE 2 FIX: a recognized Smart Search phrase NEVER navigates to
     /browse ? it becomes chips + homepage preview results. */
  if(q){
    const intent = parseSearchIntent(q);
    if(intentIsRecognized(intent)){ applySmartPhrase(q); return; }
  }

  /* Existing chips (incl. smartQuery) re-render homepage previews
     instead of falling through to Browse. */
  if(searchTokens.length){ updatePreview(); return; }

  if(!q) return;

  /* LEGACY free-text path (unrecognized plain keyword searches):
     unchanged Phase-1 behaviour. */
  const filters = mapToBrowseFilters({
    q, make: val("make"), model: val("model"),
    priceMin: Number(val("minPrice")) || 0, priceMax: Number(val("maxPrice")) || 0,
    body: val("body"), fuel: val("fuel"), trans: val("trans"), seller: val("seller"),
    deposit: Number(val("deposit")) || 0, interest: Number(val("interest")) || 0,
    term: Number(val("term")) || 72,
    affordableOnly: document.getElementById("affordableOnly")?.checked || false
  });
  const { data, count } = await searchVehicles(filters);
  if(count === 1 && data.length === 1) { navigate(`/vehicle?id=${data[0].id}`); return; }
  if(count > 1) {
    document.getElementById("quickFilters")?.classList.add("hidden");
    const urlFilters = { ...filters };
    delete urlFilters.intentPrefs; /* internal ranking hints are never serialized to the URL */
    navigate("/browse" + setParams(urlFilters));
    return;
  }
  showNoResults();
}

function showNoResults(){
  const preview = document.getElementById("homepagePreview");
  if(!preview) return;
  preview.innerHTML = `<div class="p-8 text-center w-full"><p class="font-semibold mb-2">No vehicles found</p><p class="text-[13px] text-slate-500 mb-4">Try different search terms or browse all vehicles</p><button onclick="navigate('/browse')" class="btn btn-dark mt-2">Browse All Vehicles</button></div>`;
  preview.classList.remove("hidden");
}

function fillMakes(){
  const make = document.getElementById("make");
  if(!make) return;
  MAKES.forEach(m => { const o = document.createElement("option"); o.value = m; o.textContent = m; make.appendChild(o); });
}

function fillModels(){
  const make = val("make");
  const model = document.getElementById("model");
  if(!model) return;
  model.innerHTML = `<option value="">Model</option>`;
  const list = MODELS[make];
  if(!list) return;
  list.forEach(m => { const o = document.createElement("option"); o.value = m; o.textContent = m; model.appendChild(o); });
}

function val(id) { return document.getElementById(id)?.value || ""; }

window.viewVehicle = function(id) { if(id) navigate(`/vehicle?id=${id}`); };

function syncHomepageFilters(){
  const params = new URLSearchParams(window.location.search);
  ["make","model","fuel","trans","seller","body"].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.value = params.get(id) || "";
  });
  const min = params.get("priceMin"), max = params.get("priceMax");
  if(min) document.getElementById("minPrice") && (document.getElementById("minPrice").value = min);
  if(max) document.getElementById("maxPrice") && (document.getElementById("maxPrice").value = max);
  const d = params.get("deposit"), i = params.get("interest"), t = params.get("term");
  if(d) document.getElementById("deposit") && (document.getElementById("deposit").value = d);
  if(i) document.getElementById("interest") && (document.getElementById("interest").value = i);
  if(t) document.getElementById("term") && (document.getElementById("term").value = t);
  if(params.get("affordableOnly") === "true") {
    const el = document.getElementById("affordableOnly");
    if(el) el.checked = true;
  }
}

function renderChips(){
  const box = document.getElementById("liveChips");
  if(!box) return;
  const intent = parseIntent(val("q"));
  let chips = [];
  if(intent.make) chips.push({key:"make", value:intent.make});
  if(intent.body_type) chips.push({key:"body", value:intent.body_type});
  if(intent.priceMax) chips.push({key:"priceMax", value:"Under R " + intent.priceMax});
  if(intent.transmission) chips.push({key:"trans", value:intent.transmission});
  if(intent.affordableOnly) chips.push({key:"finance", value:"Affordable"});
  box.innerHTML = chips.map(c => `<div class="chip">${c.value}<span onclick="removeChip('${c.key}')">?</span></div>`).join("");
}

window.removeChip = function(key){
  let q = val("q").toLowerCase();
  if(key === "make") MAKES.forEach(m => { q = q.replace(m.toLowerCase(), ""); });
  if(key === "body") KEYWORDS.body.forEach(b => { q = q.replace(b, ""); });
  if(key === "priceMax") q = q.replace(/\d+k?/g, "");
  document.getElementById("q").value = q.trim();
  renderChips();
};

window.quickFillMake = function(make) { document.getElementById("make").value = make; fillModels(); };
window.quickSearch = function(text) { document.getElementById("q").value = text; submit(); };
window.selectSuggestion = function(make, model) { document.getElementById("make").value = make; fillModels(); document.getElementById("model").value = model; submit(); };

