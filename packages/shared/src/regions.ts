/** US states and territories (USPS code → name), for matching local channels to a viewer's area. */
export const US_STATES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
  NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
  NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
  VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  PR: 'Puerto Rico', GU: 'Guam', VI: 'U.S. Virgin Islands', AS: 'American Samoa', MP: 'Northern Mariana Islands',
};

/** Canadian provinces and territories. */
export const CA_PROVINCES: Record<string, string> = {
  AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick', NL: 'Newfoundland and Labrador',
  NS: 'Nova Scotia', NT: 'Northwest Territories', NU: 'Nunavut', ON: 'Ontario', PE: 'Prince Edward Island',
  QC: 'Quebec', SK: 'Saskatchewan', YT: 'Yukon',
};

/** A state/province as its full name ("nc" or "North Carolina" → "North Carolina"); other input as given. */
export function regionName(country: string, region: string): string {
  const value = region.trim();
  const table = country === 'us' ? US_STATES : country === 'ca' ? CA_PROVINCES : null;
  return (table && table[value.toUpperCase()]) || value;
}

// First three ZIP digits → state, as inclusive ranges [from, to, state].
const ZIP3_STATES: [number, number, string][] = [
  [5, 5, 'NY'], [6, 7, 'PR'], [8, 8, 'VI'], [9, 9, 'PR'], [10, 27, 'MA'], [28, 29, 'RI'], [30, 38, 'NH'], [39, 49, 'ME'],
  [50, 54, 'VT'], [55, 55, 'MA'], [56, 59, 'VT'], [60, 69, 'CT'], [70, 89, 'NJ'], [100, 149, 'NY'], [150, 196, 'PA'],
  [197, 199, 'DE'], [200, 200, 'DC'], [201, 201, 'VA'], [202, 205, 'DC'], [206, 219, 'MD'], [220, 246, 'VA'], [247, 268, 'WV'],
  [270, 289, 'NC'], [290, 299, 'SC'], [300, 319, 'GA'], [320, 339, 'FL'], [341, 349, 'FL'], [350, 369, 'AL'], [370, 385, 'TN'],
  [386, 397, 'MS'], [398, 399, 'GA'], [400, 427, 'KY'], [430, 459, 'OH'], [460, 479, 'IN'], [480, 499, 'MI'], [500, 528, 'IA'],
  [530, 549, 'WI'], [550, 567, 'MN'], [569, 569, 'DC'], [570, 577, 'SD'], [580, 588, 'ND'], [590, 599, 'MT'], [600, 629, 'IL'],
  [630, 658, 'MO'], [660, 679, 'KS'], [680, 693, 'NE'], [700, 714, 'LA'], [716, 729, 'AR'], [730, 732, 'OK'], [733, 733, 'TX'],
  [734, 749, 'OK'], [750, 799, 'TX'], [800, 816, 'CO'], [820, 831, 'WY'], [832, 838, 'ID'], [840, 847, 'UT'], [850, 865, 'AZ'],
  [870, 884, 'NM'], [885, 885, 'TX'], [889, 898, 'NV'], [900, 961, 'CA'], [967, 968, 'HI'], [969, 969, 'GU'], [970, 979, 'OR'],
  [980, 994, 'WA'], [995, 999, 'AK'],
];

// First three ZIP digits → the metro area whose local stations reach it.
const ZIP3_METROS: [number, number, string][] = [
  [21, 24, 'boston'], [100, 104, 'new york'], [105, 108, 'westchester'], [110, 119, 'long island'], [150, 152, 'pittsburgh'],
  [190, 191, 'philadelphia'], [200, 205, 'washington dc'], [210, 212, 'baltimore'], [280, 282, 'charlotte'], [275, 277, 'raleigh'],
  [300, 303, 'atlanta'], [327, 328, 'orlando'], [330, 332, 'miami'], [335, 336, 'tampa'], [370, 372, 'nashville'], [380, 381, 'memphis'],
  [430, 432, 'columbus'], [440, 441, 'cleveland'], [450, 452, 'cincinnati'], [460, 462, 'indianapolis'], [480, 482, 'detroit'],
  [530, 532, 'milwaukee'], [553, 554, 'minneapolis'], [600, 606, 'chicago'], [630, 631, 'st. louis'], [640, 641, 'kansas city'],
  [700, 701, 'new orleans'], [750, 753, 'dallas'], [760, 761, 'fort worth'], [770, 775, 'houston'], [780, 782, 'san antonio'],
  [786, 787, 'austin'], [800, 802, 'denver'], [840, 841, 'salt lake city'], [850, 853, 'phoenix'], [889, 891, 'las vegas'],
  [900, 918, 'los angeles'], [919, 921, 'san diego'], [940, 941, 'san francisco'], [942, 951, 'bay area'], [956, 958, 'sacramento'],
  [970, 972, 'portland'], [980, 981, 'seattle'],
];

const CA_POSTAL: Record<string, string> = {
  A: 'NL', B: 'NS', C: 'PE', E: 'NB', G: 'QC', H: 'QC', J: 'QC', K: 'ON', L: 'ON', M: 'ON', N: 'ON', P: 'ON',
  R: 'MB', S: 'SK', T: 'AB', V: 'BC', X: 'NT', Y: 'YT',
};
const CA_POSTAL_CITIES: Record<string, string> = { M: 'toronto', H: 'montreal', T2: 'calgary', T3: 'calgary', T5: 'edmonton', T6: 'edmonton', V5: 'vancouver', V6: 'vancouver', R2: 'winnipeg', R3: 'winnipeg', K1: 'ottawa', K2: 'ottawa', B3: 'halifax', S4: 'regina', S7: 'saskatoon', G1: 'quebec city', N8: 'windsor', N9: 'windsor' };

function inRanges(ranges: [number, number, string][], value: number): string | null {
  return ranges.find(([from, to]) => value >= from && value <= to)?.[2] ?? null;
}

/** The state/province a postal code is in ("28202" → "NC", "M5V 2T6" → "ON"), or null. */
export function postalRegion(country: string, postalCode: string): string | null {
  const code = postalCode.trim().toUpperCase();
  if (country === 'us' && /^\d{5}(?:-?\d{4})?$/.test(code)) return inRanges(ZIP3_STATES, Number(code.slice(0, 3)));
  if (country === 'ca' && /^[A-Z]\d[A-Z] ?\d[A-Z]\d$/.test(code)) return CA_POSTAL[code[0]] ?? null;
  return null;
}

/**
 * Lowercase place names describing where a viewer is (city, metro, state), matched against
 * local channels' markets: { city: "Concord", region: "NC" } → ["concord", "north carolina"],
 * and a ZIP adds its metro ("28027" → "charlotte").
 */
export function locationTerms(country: string, location: { city?: string; region?: string; postalCode?: string } | null | undefined): string[] {
  if (!location) return [];
  const terms = new Set<string>();
  const city = location.city?.trim().toLowerCase().replace(/^saint /, 'st. ').replace(/^st /, 'st. ');
  if (city) terms.add(city);
  if (city === 'washington' && (country !== 'us' || /^(dc|d\.c\.|district of columbia)$/i.test(location.region?.trim() ?? ''))) terms.add('washington dc');
  const region = location.region?.trim() ? regionName(country, location.region) : '';
  if (region) terms.add(region.toLowerCase());
  const postal = location.postalCode?.trim().toUpperCase() ?? '';
  const fromPostal = postal ? postalRegion(country, postal) : null;
  if (fromPostal) terms.add(regionName(country, fromPostal).toLowerCase());
  if (country === 'us' && /^\d{5}/.test(postal)) {
    const metro = inRanges(ZIP3_METROS, Number(postal.slice(0, 3)));
    if (metro) terms.add(metro);
  }
  if (country === 'ca' && postal) {
    const cityFromPostal = CA_POSTAL_CITIES[postal.slice(0, 2)] ?? CA_POSTAL_CITIES[postal[0]];
    if (cityFromPostal) terms.add(cityFromPostal);
  }
  return [...terms];
}
