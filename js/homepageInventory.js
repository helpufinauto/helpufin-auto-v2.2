import { supabase } from "./api.js";

const PAGE_SIZE = 1000;
const CACHE_TTL_MS = 60_000;
let inventoryCache = null;
let inventoryExpiresAt = 0;
let inventoryRequest = null;
let inventoryGeneration = 0;

const INVENTORY_FIELDS = [
  "make", "model", "body_type", "fuel_type", "transmission", "owners",
  "ownership_verified", "certified_pre_owned", "roadworthy_certificate",
  "accident_free", "price", "year", "condition", "seller_type", "status"
].join(",");

export async function getHomepageInventory({ forceRefresh = false } = {}) {
  if (!forceRefresh && inventoryCache && Date.now() < inventoryExpiresAt) return inventoryCache;
  if (!forceRefresh && inventoryRequest) return inventoryRequest;

  const generation = ++inventoryGeneration;
  const request = (async () => {
    const rows = [];
    for (let start = 0; ; start += PAGE_SIZE) {
      const { data, error } = await supabase.from("vehicles")
        .select(INVENTORY_FIELDS)
        .eq("status", "active")
        .range(start, start + PAGE_SIZE - 1);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < PAGE_SIZE) break;
    }
    if (generation === inventoryGeneration) {
      inventoryCache = rows;
      inventoryExpiresAt = Date.now() + CACHE_TTL_MS;
    }
    return rows;
  })();
  inventoryRequest = request;
  try { return await request; }
  finally { if (inventoryRequest === request) inventoryRequest = null; }
}

const text = value => String(value ?? "").trim();
const values = value => text(value).split(",").map(v => v.trim()).filter(Boolean);
const eqAny = (actual, selected) => selected.some(v => text(actual).toLowerCase() === v.toLowerCase());
const containsAny = (actual, selected) => selected.some(v => text(actual).toLowerCase().includes(v.toLowerCase()));
const numericPrice = row => {
  if (row.price == null || (typeof row.price === "string" && row.price.trim() === "")) return NaN;
  const price = Number(row.price);
  return Number.isFinite(price) ? price : NaN;
};
const numericYear = row => {
  if (row.year == null || (typeof row.year === "string" && row.year.trim() === "")) return NaN;
  const year = Number(row.year);
  return Number.isInteger(year) && year > 0 && year < 10000 ? year : NaN;
};

function matchesCategory(row, type, tokens) {
  const token = tokens.find(t => t.type === type);
  if (!token) return true;
  const selected = values(token.value);
  if (!selected.length) return true;
  if (type === "make") return containsAny(row.make, selected);
  if (type === "model") return containsAny(row.model, selected);
  if (type === "body") return selected.length > 1 ? eqAny(row.body_type, selected) : containsAny(row.body_type, selected);
  if (type === "fuel") return containsAny(row.fuel_type, selected);
  if (type === "trans") return containsAny(row.transmission, selected);
  if (type === "owners") return selected.some(v => {
    if (v === "0") return (row.owners != null && Number(row.owners) === 0) || String(row.condition || "").trim().toLowerCase() === "new";
    return v === "3" ? Number(row.owners) >= 3 : Number(row.owners) === Number(v);
  });
  if (type === "year") return numericYear(row) >= Number(selected[0]);
  if (type === "priceMax") return numericPrice(row) <= Number(selected[0]);
  if (type === "oneOwner") return Number(row.owners) === 1;
  if (type === "condition") return selected[0] === "pre-owned"
    ? /pre-owned|used/i.test(text(row.condition))
    : text(row.condition).toLowerCase().includes(selected[0].toLowerCase());
  if (type === "seller") return text(row.seller_type).toLowerCase().includes(selected[0].toLowerCase());
  const flagColumn = ({ ownershipVerified: "ownership_verified", certifiedPreOwned: "certified_pre_owned", roadworthyCertified: "roadworthy_certificate", accidentFree: "accident_free" })[type];
  if (flagColumn) return row[flagColumn] === true;
  if (type === "verification") {
    const field = selected[0];
    const column = ({ ownershipVerified: "ownership_verified", certifiedPreOwned: "certified_pre_owned", roadworthyCertified: "roadworthy_certificate", accidentFree: "accident_free" })[field];
    return !!column && row[column] === true;
  }
  return true;
}

export function getHomepageContextualCounts(inventory, tokens, type, candidateValues) {
  const categoryFor = tokenType => ["verification", "ownershipVerified", "certifiedPreOwned", "roadworthyCertified", "accidentFree"].includes(tokenType)
    ? "verification"
    : ["owners", "oneOwner"].includes(tokenType) ? "owners" : tokenType;
  const targetCategory = categoryFor(type);
  const base = inventory.filter(row => tokens.every(token => categoryFor(token.type) === targetCategory || matchesCategory(row, token.type, tokens)));
  const counts = {};
  for (const candidate of candidateValues) {
    const value = String(candidate?.value ?? candidate);
    counts[value] = base.filter(row => type === "year"
      ? numericYear(row) === Number(value)
      : matchesCategory(row, type, [{ type, value }])).length;
  }
  return counts;
}

export function getHomepageOwnerNewPreviewBranches(filters) {
  const ownerZero = { ...filters, owners: "0" };
  const selectedCondition = String(filters.condition || "").trim().toLowerCase();
  const conditionNew = !selectedCondition || selectedCondition === "new"
    ? { ...filters, owners: "", condition: "new" }
    : null;
  const overlap = conditionNew
    ? { ...filters, owners: "0", condition: "new" }
    : null;
  return { ownerZero, conditionNew, overlap };
}

export function combineHomepageOwnerNewPreviewResults(ownerZeroResult, newConditionResult, overlapResult) {
  const merged = [];
  const seen = new Set();
  const maxLength = Math.max(ownerZeroResult.data?.length || 0, newConditionResult.data?.length || 0);
  for (let i = 0; i < maxLength; i++) {
    for (const vehicle of [ownerZeroResult.data?.[i], newConditionResult.data?.[i]]) {
      if (!vehicle) continue;
      const key = vehicle.id != null
        ? String(vehicle.id)
        : [vehicle.make, vehicle.model, vehicle.year, vehicle.price, vehicle.created_at].join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(vehicle);
    }
  }
  return {
    data: merged.slice(0, 8),
    count: Math.max(0, (ownerZeroResult.count || 0) + (newConditionResult.count || 0) - (overlapResult.count || 0))
  };
}

export function getHomepageInventoryOptions(inventory, type) {
  const unique = selector => [...new Set(inventory.map(selector).map(text).filter(Boolean))];
  if (type === "make") return unique(v => v.make).sort((a,b) => a.localeCompare(b));
  if (type === "model") return unique(v => v.model).sort((a,b) => a.localeCompare(b));
  if (type === "body") return unique(v => v.body_type).sort((a,b) => a.localeCompare(b));
  if (type === "fuel") return unique(v => v.fuel_type).sort((a,b) => a.localeCompare(b));
  if (type === "trans") return unique(v => v.transmission).sort((a,b) => a.localeCompare(b));
  if (type === "owners") {
    const options = [];
    if (inventory.some(v => (v.owners != null && Number(v.owners) === 0) || String(v.condition || "").trim().toLowerCase() === "new"))
      options.push({ value: "0", label: "0 Owners / New" });
    for (const value of ["1", "2", "3"]) {
      if (inventory.some(v => value === "3" ? Number(v.owners) >= 3 : Number(v.owners) === Number(value)))
        options.push({ value, label: value === "3" ? "3+" : value });
    }
    return options;
  }
  if (type === "verification") return [
    ["ownershipVerified", "ownership_verified", "Ownership Verified"],
    ["certifiedPreOwned", "certified_pre_owned", "Certified Pre-Owned"],
    ["roadworthyCertified", "roadworthy_certificate", "Roadworthy Certificate"],
    ["accidentFree", "accident_free", "Accident Free"]
  ].filter(([, field]) => inventory.some(v => v[field] === true)).map(([value,,label]) => ({ value, label }));
  if (type === "year") return [...new Set(inventory.map(numericYear).filter(Number.isFinite))]
    .sort((a,b) => b - a)
    .map(String);
  if (type === "priceMax") {
    const prices = inventory.map(numericPrice).filter(Number.isFinite);
    const maxPrice = prices.reduce((max, price) => Math.max(max, price), 0);
    if (!maxPrice) return [];
    const step = 100000;
    const caps = [];
    for (let cap = step; cap < maxPrice; cap += step) caps.push(String(cap));
    caps.push(String(Math.ceil(maxPrice / step) * step));
    return [...new Set(caps)].map(value => ({ value, label: `Up to R${Number(value).toLocaleString()}` }));
  }
  return [];
}
