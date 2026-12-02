import type { CrossVmSource } from "truebill-verify";
import { COSMOS_CHAIN_ID, restBase } from "./config";

/**
 * Finds calls made through post-quantum-signed native transactions. QoreChain's eth_getLogs does not return the events of
 * those calls, so invoices and registrations made that way are found by searching transactions. The SDK is loaded on demand.
 */
export const crossVmSource: CrossVmSource = async (contract, fromHeight) => {
  const { listCrossVmCalls } = await import("truebill-native");
  return listCrossVmCalls({ rest: restBase(), cosmosChainId: COSMOS_CHAIN_ID }, contract, { fromHeight });
};
