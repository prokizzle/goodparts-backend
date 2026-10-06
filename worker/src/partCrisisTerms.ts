// Part-specific terms are shared by the worker eligibility gate and the mobile display gate.
const SELF_ACTS = ["kill", "kills", "killing", "hurt", "hurts", "hurting", "harm", "harms", "harming",
  "cut", "cuts", "cutting", "burn", "burns", "burning", "hang", "hangs", "hanging", "unalive",
  "unalives", "unaliving", "starve", "starves", "starving"];
const SELVES = ["myself", "herself", "himself", "themselves", "themself", "yourself", "ourselves"];
const OWNERS = ["my", "her", "his", "their", "your", "our", "its"];
const NEGATIONS = ["not", "doesnt", "dont", "didnt", "wont", "does not", "do not", "did not", "never"];
const WANTS = ["want to", "wants to", "wanting to", "wanted to"];
const NOT_WANTED = ["live", "exist", "be here", "be alive", "wake up", "go on", "be here anymore"];

export const PART_CRISIS_TERMS: readonly string[] = Object.freeze([
  "self harm", "self harms", "self harming", "self harmed", "self injury", "self injuring", "self injures",
  "self injurious", "self destructive", "self destruction", "self mutilation", "suicide", "suicidal",
  "suicidality", "overdose", "overdosing", "overdoses", "overdosed", "cutter", "cutting", "death wish",
  "wants to die", "wanting to die", "wanted to die", "wish to die", "wishes to die", "no reason to live",
  "end it", "end it all", "ends it all", "end everything", "wants to disappear", "jump off", "jumps off",
  "jumping off", "razor", "blade", "pills",
  ...SELF_ACTS.flatMap((act) => SELVES.map((self) => `${act} ${self}`)),
  ...OWNERS.flatMap((owner) => [`end ${owner} life`, `end ${owner} own life`, `ending ${owner} life`,
    `take ${owner} life`, `take ${owner} own life`, `harming ${owner} body`, `hurting ${owner} body`,
    `cut ${owner} arms`, `cuts ${owner} arms`, `cutting ${owner} arms`]),
  ...["she", "he", "they", "it", "i"].flatMap((who) => [`wish ${who} was dead`, `wish ${who} were dead`,
    `wishes ${who} was dead`, `wishes ${who} were dead`]),
  ...NEGATIONS.flatMap((neg) => WANTS.flatMap((want) => NOT_WANTED.map((what) => `${neg} ${want} ${what}`))),
]);
