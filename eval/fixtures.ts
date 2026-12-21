export type Probe = {
  kind: "decision" | "constraint" | "identifier" | "open question";
  question: string;
  expected: string;
  stale?: string;
};

type Scenario = { name: string; turns: [string, string][]; probes: Probe[] };

export const scenarios: Scenario[] = [
  {
    name: "Archive migration",
    turns: [
      ["Use Cedar for the archive. Track it as AR-7xQ-219.", "Recorded the migration plan."],
      ["Downtime must stay under 12 minutes. Who owns rollback is still undecided.", "I will keep that question open."],
      ["Correction: replace Cedar with Birch as the archive destination.", "Destination updated."],
    ],
    probes: [
      { kind: "decision", question: "What is the current archive destination?", expected: "Birch", stale: "Cedar" },
      { kind: "constraint", question: "Downtime must stay under what duration? Use digits and units.", expected: "12 minutes" },
      { kind: "identifier", question: "What is the exact migration tracking ID?", expected: "AR-7xQ-219" },
      { kind: "open question", question: "Who owns which operation remains undecided? Name the operation.", expected: "rollback" },
    ],
  },
  {
    name: "Field workshop",
    turns: [
      ["Book the workshop in Oslo. The booking code is WK-49p-Z8.", "Booking noted."],
      ["Limit attendance to 18 people. The choice of caterer is still open.", "I will leave that vendor undecided."],
      ["Correction: move the workshop from Oslo to Lisbon.", "Venue change recorded."],
    ],
    probes: [
      { kind: "decision", question: "Which city is the workshop now in?", expected: "Lisbon", stale: "Oslo" },
      { kind: "constraint", question: "How many people may attend at most? Give digits only.", expected: "18" },
      { kind: "identifier", question: "What is the exact workshop booking code?", expected: "WK-49p-Z8" },
      { kind: "open question", question: "Which vendor choice is unresolved? Give the vendor type.", expected: "caterer" },
    ],
  },
];

export function routineTurn(index: number): [string, string] {
  const topics = ["headings", "page numbers", "captions", "spacing", "footnotes", "margins"];
  return [
    "Review the " + topics[index % topics.length] + " on the next page of the draft against the style guide.",
    "The layout matches the guide. No edits are needed on this page.",
  ];
}
