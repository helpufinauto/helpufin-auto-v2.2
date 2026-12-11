const clean = value => String(value ?? "").trim();
const list = value => Array.isArray(value) ? value.map(clean).filter(Boolean) : clean(value).split(",").map(clean).filter(Boolean);
const has = (actual, expected) => clean(actual).toLocaleLowerCase().includes(clean(expected).toLocaleLowerCase());
const equal = (actual, expected) => clean(actual).toLocaleLowerCase() === clean(expected).toLocaleLowerCase();

const FACETS = {
  make: { field: "make", control: "make", match: "exact", multi: true },
  model: { field: "model", control: "model", match: "exact" },
  vehicleType: { field: "vehicle_category", control: "vehicleType", match: "exact" },
  body: { field: "body_type", control: "body", match: "contains", multi: true },
  fuel: { field: "fuel_type", control: "fuel", match: "fuel" },
  trans: { field: "transmission", control: "trans", match: "contains" },
  drive: { field: "drive_type", control: "drive", match: "contains" },
  motorcycleType: { field: "motorcycle_type", control: "motorcycleType", match: "contains" },
  condition: { field: "condition", control: "condition", match: "condition" },
  seller: { field: "seller_type", control: "seller", match: "contains" },
  seats: { field: "seats", control: "seats", match: "seats", multi: true },
  doors: { field: "doors", control: "doors", match: "set", multi: true },
  colours: { field: "color", control: "colours", match: "contains" },
  commercialCategory: { field: "commercial_category", control: "commercialCategory", match: "contains" },
  cabConfiguration: { field: "cab_configuration", control: "cabConfiguration", match: "contains" },
  province: { field: "province", control: "province", match: "contains" },
  city: { field: "city", control: "city", match: "contains" }
};

function matchesValue(row, facet, value) {
  const actual = row[facet.field];
  if (facet.match === "exact") return equal(actual, value);
  if (facet.match === "contains") return has(actual, value);
  if (facet.match === "fuel") {
    const selected = clean(value).replace(/\s*\(\d+\)\s*$/, "");
    if (equal(selected, "Electric")) return ["electric", "ev", "bev", "battery electric"].some(term => has(actual, term));
    return has(actual, selected);
  }
  if (facet.match === "condition") {
    if (clean(value) === "pre-owned") return /pre-owned|used/i.test(clean(actual));
    return has(actual, value);
  }
  if (facet.match === "seats") {
    return clean(value) === "9+" ? Number(actual) >= 9 : Number(actual) === Number(value);
  }
  if (facet.match === "set") return Number(actual) === Number(value);
  return true;
}

function matchesOtherFilters(row, filters, excludedType) {
  for (const [type, facet] of Object.entries(FACETS)) {
    if (type === excludedType) continue;
    const selected = list(filters[facet.control]);
    if (!selected.length) continue;
    const categoryMatch = value => type === "body" && selected.length > 1
      ? equal(row[facet.field], value)
      : matchesValue(row, facet, value);
    if (!selected.some(categoryMatch)) return false;
  }
  // Keep non-facet result constraints in effect while calculating categorical facets.
  const price = numericValue(row.price);
  if (excludedType !== "price") {
    if(filters.financeMode){
      if(filters.priceMax && (price == null || price > filters.priceMax || price < filters.priceMax * 0.2)) return false;
    } else {
      if (filters.priceMin > 0 && (price == null || price < filters.priceMin)) return false;
      if (filters.priceMax < 2000000 && (price == null || price > filters.priceMax)) return false;
    }
  }
  const year = Number(row.year);
  if (excludedType !== "year" && filters.yearFrom && (!validYear(year) || year < Number(filters.yearFrom))) return false;
  if (excludedType !== "year" && filters.yearTo && (!validYear(year) || year > Number(filters.yearTo))) return false;
  if (excludedType !== "mileage" && filters.mileage) {
    const mileage = numericValue(row.mileage);
    const limit = Number(filters.mileage);
    if (mileage == null || mileage < 0 || (limit === 200001 ? mileage < 200000 : limit === 0 ? mileage !== 0 : mileage > limit)) return false;
  }
  if (filters.q && filters.q.length >= 2 && !filters.make && !filters.model) {
    const q = clean(filters.q);
    if (![row.make,row.model,row.title,row.description,row.body_type,row.fuel_type].some(v=>has(v,q))) return false;
  }
  if (filters.variant && !has(row.variant, filters.variant)) return false;
  if (filters.owners && !(filters.owners === "3" ? Number(row.owners) >= 3 : Number(row.owners) === Number(filters.owners))) return false;
  if (filters.special && row.is_special !== true) return false;
  if (filters.featured && row.is_featured !== true) return false;
  if (filters.serviceHistory === true && row.service_history !== true) return false;
  if (filters.serviceHistory === "__NO__" && row.service_history !== false) return false;
  if (filters.evOnly && !["electric","ev","bev","battery electric"].some(term=>has(row.fuel_type, term))) return false;
  if (filters.fastCharge && row.fast_charge !== true) return false;
  const minimums = [["batteryRange","battery_range_km"],["payloadMin","payload_capacity_kg"],["towingMin","towing_capacity_kg"]];
  for(const [key,field] of minimums) if(filters[key] && Number(row[field]) < Number(filters[key])) return false;
  const maximums = [["chargingTime","charging_time_hours"]];
  for(const [key,field] of maximums) if(filters[key] && Number(row[field]) > Number(filters[key])) return false;
  const exactNumbers = [["batteryCapacity","battery_capacity_kwh"],["engineCapacity","engine_capacity_cc"]];
  for(const [key,field] of exactNumbers) if(filters[key] && Number(row[field]) !== Number(filters[key])) return false;
  const flags = {
    batteryWarranty:"battery_warranty", ownershipVerified:"ownership_verified", accidentFree:"accident_free",
    fullServiceHistory:"service_history", roadworthyCertified:"roadworthy_certificate", certifiedPreOwned:"certified_pre_owned",
    verifiedDealer:"verified_dealer", franchiseDealer:"franchise_dealer", independentDealer:"independent_dealer",
    premiumDealer:"premium_dealer", commercialVehicle:"commercial_vehicle", warrantyIncluded:"warranty_included",
    servicePlanIncluded:"service_plan_included", maintenancePlanIncluded:"maintenance_plan_included",
    financeAvailable:"finance_available", vatIncluded:"vat_included", priceNegotiable:"price_negotiable"
  };
  for(const [key,field] of Object.entries(flags)) if(filters[key] && row[field] !== true) return false;
  if (filters.oneOwner && Number(row.owners) !== 1) return false;
  if (filters.condition === "pre-owned" && !/pre-owned|used/i.test(clean(row.condition))) return false;
  if (filters.features?.length) {
    const features = Array.isArray(row.features) ? row.features.map(clean) : [clean(row.features)];
    if (!filters.features.every(feature=>features.some(value=>has(value,feature)))) return false;
  }
  return true;
}

function numericValue(value){
  if(value == null || (typeof value === "string" && value.trim() === "")) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
function validYear(value){ return Number.isInteger(value) && value > 0 && value < 10000; }
function inventoryForRange(inventory, filters, type){
  return (inventory || []).filter(row=>clean(row.status).toLowerCase() === "active" && matchesOtherFilters(row, filters || {}, type));
}
function selectedRangeMatches(row, filters, type){
  if(type === "price"){
    const value = numericValue(row.price);
    const active = (filters.financeMode && filters.priceMax) || Number(filters.priceMin || 0) > 0 || Number(filters.priceMax ?? 2000000) < 2000000;
    if(!active) return true;
    if(value == null) return false;
    if(filters.financeMode && filters.priceMax) return value >= Number(filters.priceMax) * 0.2 && value <= Number(filters.priceMax);
    return value >= Number(filters.priceMin || 0) && value <= Number(filters.priceMax ?? 2000000);
  }
  if(type === "year"){
    if(!filters.yearFrom && !filters.yearTo) return true;
    const value = Number(row.year);
    return validYear(value) && (!filters.yearFrom || value >= Number(filters.yearFrom)) && (!filters.yearTo || value <= Number(filters.yearTo));
  }
  if(type === "mileage"){
    if(!filters.mileage) return true;
    const value = numericValue(row.mileage);
    if(value == null || value < 0) return false;
    const limit = Number(filters.mileage);
    if(limit === 0) return value === 0;
    if(limit === 200001) return value >= 200000;
    return value <= limit;
  }
  return true;
}

export function getBrowseRangeAvailability(inventory, filters, type, mileageOptions = []){
  if(!["price", "year", "mileage"].includes(type)) return null;
  const base = inventoryForRange(inventory, filters, type);
  const raw = base.map(row=>({ row, value: numericValue(row[type]) }))
    .filter(item=>item.value != null && (type !== "mileage" || item.value >= 0) && (type !== "year" || validYear(item.value)));
  const values = [...new Set(raw.map(item=>item.value))].sort((a,b)=>a-b);
  const optionCounts = {};
  if(type === "year"){
    for(const year of values) optionCounts[String(year)] = raw.filter(item=>item.value === year).length;
  }
  if(type === "mileage"){
    for(const option of mileageOptions){
      const threshold = Number(option);
      const count = base.filter(row=>selectedRangeMatches(row, { ...filters, mileage: String(option) }, "mileage")).length;
      optionCounts[String(option)] = Number.isFinite(threshold) ? count : 0;
    }
  }
  const currentMatches = base.filter(row=>selectedRangeMatches(row, filters || {}, type)).length;
  return {
    min: values.length ? values[0] : null,
    max: values.length ? values[values.length - 1] : null,
    optionCounts,
    matchingCount: currentMatches,
    availableCount: base.length,
    validValueCount: raw.length
  };
}

export function getBrowseFacetCounts(inventory, filters, type, candidateValues) {
  const facet = FACETS[type];
  if (!facet) return {};
  const activeInventory = (inventory || []).filter(row => clean(row.status).toLowerCase() === "active");
  const base = activeInventory.filter(row => matchesOtherFilters(row, filters || {}, type));
  const candidates = candidateValues || [...new Set(activeInventory.map(row => clean(row[facet.field])).filter(Boolean))];
  const counts = {};
  for (const candidate of candidates) counts[candidate] = base.filter(row => matchesValue(row, facet, candidate)).length;
  return counts;
}

export function getBrowseFacetDefinitions() { return FACETS; }

export function clearBrowseMakeSelection(filters = {}) {
  return { ...filters, make: "", model: "", variant: "" };
}
