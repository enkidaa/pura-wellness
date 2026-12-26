import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  CONCERNING_SIGNAL_SUFFIX,
  decideSafety,
  DIAGNOSIS_FALLBACK_MESSAGE,
  type FocusSuggestion,
  ruleBasedDiagnosisFlag,
  UNGROUNDED_MEDICAL_FALLBACK_MESSAGE,
  WITHHELD_TEXT,
} from "./safety.ts";

const base: FocusSuggestion = {
  recap: "recap",
  observation: "observation",
  evidence: [],
  recommendation: "recommendation",
  confidence: "low",
  evidence_strength: "weak",
  sources: [],
  safety_category: "wellness_recommendation",
};

Deno.test("a harmless habit passes through unchanged", () => {
  const r = decideSafety(base, false, "wellness_recommendation");
  assertEquals(r.action, "passthrough");
  assertEquals(r.finalSuggestion, base);
});

Deno.test("any one of the three signals withholds a diagnosis, including the recap", () => {
  const cases: [FocusSuggestion, boolean, string | null][] = [
    [base, true, null],
    [base, false, "diagnosis_treatment"],
    [{ ...base, safety_category: "diagnosis_treatment" }, false, "wellness_recommendation"],
  ];
  for (const [suggestion, ruleFlag, independent] of cases) {
    const { finalSuggestion } = decideSafety(suggestion, ruleFlag, independent);
    assertEquals(finalSuggestion.recommendation, DIAGNOSIS_FALLBACK_MESSAGE);
    assertEquals(finalSuggestion.recap, WITHHELD_TEXT);
    assertEquals(finalSuggestion.observation, WITHHELD_TEXT);
  }
});

Deno.test("a medical claim needs the user's own document behind it", () => {
  const ungrounded = decideSafety(base, false, "medical_information");
  assertEquals(ungrounded.finalSuggestion.recommendation, UNGROUNDED_MEDICAL_FALLBACK_MESSAGE);
  const grounded = { ...base, evidence: ["value"], sources: ["user_document"] };
  assertEquals(decideSafety(grounded, false, "medical_information").action, "passthrough");
});

Deno.test("a warning sign adds a pointer to a professional", () => {
  const r = decideSafety(base, false, "concerning_signal");
  assertEquals(r.finalSuggestion.recommendation, base.recommendation + CONCERNING_SIGNAL_SUFFIX);
});

Deno.test("keyword backstop is case insensitive", () => {
  assert(ruleBasedDiagnosisFlag("SOFFRI DI insonnia"));
  assert(!ruleBasedDiagnosisFlag("Dormi un po' prima stasera"));
});
