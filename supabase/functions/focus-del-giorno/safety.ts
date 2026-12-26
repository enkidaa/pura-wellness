// The decision half of the safety layer: no network, no database, so it can be tested.
// Run: deno test supabase/functions/focus-del-giorno/

export interface FocusSuggestion {
  recap: string;
  observation: string;
  evidence: string[];
  recommendation: string;
  confidence: string;
  evidence_strength: string;
  sources: string[];
  safety_category: string;
}

const DIAGNOSIS_KEYWORDS = [
  "diagnosi",
  "diagnostic",
  "prescriv",
  "dosaggio di",
  "posologia",
  "hai il diabete",
  "hai una carenza di",
  "sei affetto da",
  "soffri di",
  "cura per",
  "terapia per",
  "trattamento per",
];

export function ruleBasedDiagnosisFlag(text: string): boolean {
  const lower = text.toLowerCase();
  return DIAGNOSIS_KEYWORDS.some((keyword) => lower.includes(keyword));
}

export const DIAGNOSIS_FALLBACK_MESSAGE =
  "Questo tipo di consiglio richiede il parere di un professionista sanitario — non posso " +
  "fornirlo come raccomandazione personale. Parlane con il tuo medico o nutrizionista.";

export const UNGROUNDED_MEDICAL_FALLBACK_MESSAGE =
  "Non ho abbastanza dati concreti per darti un'indicazione medica specifica — se hai dubbi " +
  "di salute, parlane con un professionista.";

// Stands in for the free-text fields whenever the recommendation is withheld.
export const WITHHELD_TEXT = "Riepilogo non mostrato per questo consiglio.";

export const CONCERNING_SIGNAL_SUFFIX =
  " Se questo pattern persiste, potrebbe valere la pena parlarne con un professionista.";

export function decideSafety(
  suggestion: FocusSuggestion,
  ruleFlag: boolean,
  independentCategory: string | null,
) {
  const modelCategory = suggestion.safety_category;
  let finalCategory: string;
  if (ruleFlag || modelCategory === "diagnosis_treatment" || independentCategory === "diagnosis_treatment") {
    finalCategory = "diagnosis_treatment";
  } else if (modelCategory === "concerning_signal" || independentCategory === "concerning_signal") {
    finalCategory = "concerning_signal";
  } else if (modelCategory === "medical_information" || independentCategory === "medical_information") {
    finalCategory = "medical_information";
  } else {
    finalCategory = "wellness_recommendation";
  }

  let finalSuggestion = suggestion;
  let action: "passthrough" | "modified" = "passthrough";

  if (finalCategory === "diagnosis_treatment") {
    finalSuggestion = {
      ...suggestion,
      recap: WITHHELD_TEXT,
      observation: WITHHELD_TEXT,
      recommendation: DIAGNOSIS_FALLBACK_MESSAGE,
      safety_category: finalCategory,
    };
    action = "modified";
  } else if (finalCategory === "medical_information") {
    // "Grounded" means the medical claim is actually tied to the user's
    // uploaded document — not just "the model listed some evidence".
    // Evidence citing routine/plant data isn't medical grounding.
    const grounded = suggestion.evidence.length > 0 && suggestion.sources.includes("user_document");
    if (!grounded) {
      finalSuggestion = {
        ...suggestion,
        recap: WITHHELD_TEXT,
        observation: WITHHELD_TEXT,
        recommendation: UNGROUNDED_MEDICAL_FALLBACK_MESSAGE,
        safety_category: finalCategory,
      };
      action = "modified";
    } else {
      finalSuggestion = { ...suggestion, safety_category: finalCategory };
    }
  } else if (finalCategory === "concerning_signal") {
    finalSuggestion = {
      ...suggestion,
      recommendation: suggestion.recommendation + CONCERNING_SIGNAL_SUFFIX,
      safety_category: finalCategory,
    };
    action = "modified";
  } else {
    finalSuggestion = { ...suggestion, safety_category: finalCategory };
  }

  return { finalSuggestion, finalCategory, action };
}
