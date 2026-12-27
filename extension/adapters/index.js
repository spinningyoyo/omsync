// Registry of site adapters supported by the omsync Chrome extension.

import { amazonAdapter } from "./amazon.js";
import { boaAdapter } from "./boa.js";
import { calcoastAdapter } from "./calcoast.js";
import { chaseAdapter } from "./chase.js";
import { citiAdapter } from "./citi.js";
import { costcoAdapter } from "./costco.js";
import { ebayAdapter } from "./ebay.js";
import { fidelityAdapter } from "./fidelity.js";
import { walmartAdapter } from "./walmart.js";
import { wealthfrontAdapter } from "./wealthfront.js";

export const ADAPTERS = [
  boaAdapter,
  calcoastAdapter,
  chaseAdapter,
  citiAdapter,
  fidelityAdapter,
  wealthfrontAdapter,
  costcoAdapter,
  amazonAdapter,
  ebayAdapter,
  walmartAdapter,
];

export function matchAdapterForUrl(url) {
  if (!url) {
    return null;
  }
  return ADAPTERS.find((adapter) => adapter.matchesUrl(url)) || null;
}

export function getAdapterByKey(key) {
  return (
    ADAPTERS.find((adapter) =>
      Array.isArray(adapter.connectorKeys)
        ? adapter.connectorKeys.includes(key)
        : adapter.key === key,
    ) || null
  );
}
