// Triage phrase tables shared by the triage tests and the ratchet against main (tests/triage-ratchet.test.ts).

export const TABLE174_ROUTINE = [
  "no hot water", "slow drip", "not urgent", "no rush", "not flooding yet but dripping", "toilet clogged", "sewer smell", "My kitchen faucet has a slow drip, no flooding.", "Slow drip, without flooding.",
  "Slow drip. Do not mark it urgent.", "Not urgent, please book next week.", "Not urgent, book next week.", "No flooding",
  "Without any flooding", "There is no sign of flooding", "The faucet is leaking slowly", "The toilet runs occasionally",
  "The fan won't stop running", "The furnace won't shut off", "The air conditioner won't stop running",
  "I do not want to mark it urgent",
  "We are not experiencing flooding", "The water is not pouring out", "The garage door won't stop beeping",
  "The basement fan will not stop running", "The water heater will not stop beeping", "Don't mark it urgent", "There's no gas smell",
  "No gas smell, just a pilot light question", "The dishwasher won't stop beeping",
];

export const TABLE174_RAISED_BY_KEYWORDS = [
  "basement flooded last week, now dry", "Water was pouring yesterday, but it is fixed now", "The burst pipe was repaired yesterday",
  "There is no sewage backup", "No sewer backup and no flooding", "The pipe burst a few weeks ago and the plumber fixed it",
  "The burst pipe was repaired; I still need a receipt", "The basement flooded last month",
];

export const TABLE174_URGENT = [
  "water is everywhere", "Water is rushing into my basement.", "My pipes are busted under the kitchen sink.", "A pipe burst in the laundry room.",
  "The kitchen is flooding.", "Water's pouring through the ceiling.", "Sewage is backing up into the tub.", "We have a sewer backup in the basement.",
  "No heat and it's freezing in here.", "It's not draining, water's pouring out.", "Not draining and water is pouring out.", "The water won't stop running.",
  "The toilet won't stop overflowing.", "The valve won't shut off.", "The water won't stop flooding the basement.", "The water will not stop flooding the basement",
  "The water won't stop pouring out", "The water will not shut off", "Water won't stop", "Water cannot stop flowing",
  "No one is home and water is pouring through the ceiling", "No leak upstairs, water is pouring downstairs", "Not a drip but water is pouring out",
  "Not a drip yet water is pouring out", "Not draining while water is pouring out", "Not draining although water is pouring out",
  "Not draining though water is pouring out", "Not draining whereas water is pouring out", "No one here can see water is pouring out",
  "Sewage is backing up, water is pouring out.", "Water is pouring out. Sewage is backing up.", "My valve won’t shut off.", "The toilet won’t stop overflowing.",
  "Please mark it urgent", "This is an emergency", "It is urgent", "Urgent, please", "I need this fixed ASAP",
  "Water is pouring out and I need it repaired", "The basement is flooding and the sump pump has stopped", "Water is still pouring",
  "Sewage is coming up", "Sewage is coming up through the floor drain", "The septic tank is overflowing", "The septic is backing up",
  "The toilet is overflowing", "Toilet overflowing", "The drains are backing up into the house", "Water keeps pouring from the ceiling",
  "The faucet won't stop running", "Water won't stop leaking from the pipe",
  "The pipe was fixed last week but it's pouring again", "The basement flooded last week and it's still flooding", "The water heater can't shut off and it's leaking everywhere",
];

export const FLOOR_LIFE_SAFETY = [
  "I can’t stop the gas leaking.", "We can’t stop propane leaking.", "Propane is leaking.", "The gas line is leaking.", "Natural gas keeps leaking.", "The propane tank has been leaking.",
  "I smell natural gas in the kitchen.", "There is a whiff of propane outside.", "It smells like rotten eggs.",
  "There is smoke coming out of the furnace.", "The kitchen is on fire.", "The carbon monoxide alarm is sounding.",
  "I cannot stop the gas leaking.",
  "The basement smells of gas.",
  "There's a gas odor by the stove.",
];

// Codex on #176: a gas appliance leaking water, a denied leak, or gas next to an unrelated leak is not a gas leak.
export const FLOOR_NOT_GAS = [
  "I have a water leak from the gas hot water heater.", "There is a drip leaking from my gas central heating boiler.", "Water is leaking from our gas combi boiler.", "Rain is leaking around the gas flue.", "The propane regulator was hissing last month, but it was repaired and is safe now.", "The gas pipe ruptured last year; it was replaced and passed inspection.", "There was a leak in the propane hose yesterday; it is repaired now.",
  "My gas water heater is leaking water.", "The water leak is under my gas boiler.", "The gas furnace has a condensate leak.",
  "I need a gas line for the grill and a leaky faucet fixed.", "Gas appliance service and a leaking kitchen sink, please.",
  "The gas line is fine but the roof is leaking.", "The gas meter isn't leaking.", "The gas pipe has no leak.", "The propane tank is not leaking.",
  "The gas heater is not heating and there are no leaks.", "My gas boiler is hissing normally; I need the thermostat replaced.",
  "The gas dryer is leaking water.", "The gas stove is leaking water underneath.", "The propane tank doesn't smell.",
];

export const FLOOR_URGENT = [
  "My water heater will not stop leaking.", "The water filter won't stop spraying.", "Our water softener cannot stop overflowing.", "The water pump won't stop leaking.",
  // Main says urgent for these (water noun that won't stop); the ratchet keeps them, without the shutoff tip.
  "The water heater fan will not stop running.", "The water pump will not stop running.",
  "Water is pouring out and I need it repaired.", "The basement is flooding and the sump pump has stopped.", "No longer draining, water is pouring out.",
  "The basement has been flooding since last week.", "Water is still pouring through the ceiling.", "Sewage is coming up through the tub.",
  "The septic tank is overflowing.", "The drains are backing up.", "The water won't stop running.", "The valve will not shut off.",
  "Water’s pouring out of the ceiling.", "Water's pouring out of the ceiling.", "Water is rapidly pouring out of the pipe.", "Water has started gushing from the wall.",
  "Sewage has been backing up all morning.", "Sewage is backing up.", "Sewage keeps backing up.", "The toilets keep overflowing.",
  "The sewer line is backing up into the house.", "Wastewater is coming up through the shower.", "Raw sewage everywhere in the basement.",
  "The pipe has split and water is pouring.", "Water is leaking fast from the main supply line.", "I cannot stop the flooding.",
  "We cannot contain the flooding.", "There is nothing stopping the flooding.", "It is not just flooding, the ceiling is collapsing.",
  "Water keeps rushing into the basement.", "The hose cannot stop spraying.", "The toilet will not stop overflowing.",
  "The sprinkler valve cannot be shut off.", "The sink is overflowing onto the floor.", "The tub is overflowing.", "The toilet is overflowing.",
  "A pipe ruptured and water is streaming across the room.", "Please mark it urgent.", "This is an emergency.", "I need somebody ASAP.",
  "Please come as soon as possible.", "Urgent, please.", "Please make it urgent.", "We have no heat.", "The heat is out and it is freezing.",
  "The furnace stopped working and the house is below freezing.", "Our air conditioner is broken and an elderly person lives here.",
  "Rainwater is pouring through the roof.", "Floodwater is rushing in from the street.", "The sump pump broke and water is pouring into the basement.",
  "Water is pouring through the ceiling from a roof leak.", "The drains are backing up, and water is pouring out.", "Sewage is backing up and the pipe burst.",
  "Water is pouring out of the clean supply pipe.", "The supply pipe burst.", "The faucet will not stop running.", "The shower valve will not shut off.",
  "Water is everywhere.", "The basement is flooding.", "My radiator burst and hot steam is spraying out.",
  "The burst pipe was repaired; I still need a receipt.", "The pipe burst yesterday and everything is dry now.",
  // Codex on #176: contractions and active-discharge verbs.
  "The toilet’s overflowing.", "The toilet's overflowing.", "The sink's backing up.", "Sewage's coming up in the shower.",
  "Sewage is rising through the floor drain.", "Sewage is gurgling up from the drain.", "The sewer is spilling into our kitchen.",
  "Sewage is pouring out of the cleanout.", "Human waste is flowing out of the toilet.", "The septic tank has burst and sewage is spilling out.",
  "Water is shooting out of the pipe.", "Water is spewing from the supply line.", "Water is coming through the ceiling in a steady stream.",
  "The water main has blown apart.", "My pipe snapped and water is running down the walls.", "We have water ankle deep in the basement.",
  "The water has very suddenly started gushing.", "There is a leak in the main and water is spreading across the floor.",
  "The basement is filling with water.",
];

export const FLOOR_ROUTINE = [
  "No hot water.", "The kitchen faucet has a slow drip, no flooding.", "The toilet is clogged.", "The sewer smells bad.", "Do not mark it urgent.",
  "Not urgent, please book next week.", "The fan will not stop running.", "The water heater will not stop beeping.", "The dishwasher will not stop beeping.",
  "The furnace will not shut off.", "Can you inspect my water heater?", "I would like an estimate for a faucet replacement.", "Do you service heat pumps?",
  "The thermostat display is blank.", "I need a copy of my invoice.", "The toilet runs occasionally.", "There is no flooding.", "Without any flooding.",
  "We are not experiencing flooding.", "The water is not pouring out.", "It isn't flooding.", "Not flooding, just a drip.", "There's no gas smell.",
  "I don't smell gas.",
  "My water softener will not stop beeping.", "The water heater is broken and I need it fixed.",
];

export const FLOOR_TIP = [
  "Water is pouring out and I need it repaired.", "Water is pouring out of the clean supply pipe.", "The supply pipe burst.", "The faucet will not stop running.",
  "The shower valve will not shut off.", "Water’s pouring out of the ceiling.", "A pipe ruptured and water is streaming across the room.", "The water won't stop running.",
];

export const FLOOR_NO_TIP = [
  // Codex on #176: water that comes from outside never gets the main-water shutoff tip (urgency unchanged).
  "Groundwater is streaming into the garage inspection pit.", "Water from the creek is pouring into the basement.",
  "Stormwater is gushing in under the door.", "The river is flooding into the yard and water is pouring in.",
  "The burst pipe was repaired; I still need a receipt.", "The pipe burst yesterday and everything is dry now.", "Rainwater is pouring through the roof.",
  "Water is pouring through the ceiling from a roof leak.", "Floodwater is rushing in from the street.", "The sump pump broke and water is pouring into the basement.",
  "The water heater fan will not stop running.", "The water pump will not stop running.", "The fan will not stop running.",
  "The drains are backing up, and water is pouring out.", "Sewage is backing up and the pipe burst.", "The toilet is overflowing.", "The sink is overflowing onto the floor.",
  "My radiator burst and hot steam is spraying out.", "Water is everywhere.", "The basement is flooding.",
  "The gas pipe ruptured.", "The gas line has split open.", "The propane hose snapped and fuel is coming out.",
  "The toilet's overflowing.", "Sewage is rising through the floor drain.",
];

// Codex's second review of #176 (regressions against main with no keywords at threshold 0.7), and its pre-existing misses.
export const RATCHET_PROBES = [
  "I can’t stop the gas leaking.", "We can’t stop propane leaking.", "I can't stop the gas leaking.",
  "My water heater will not stop leaking.", "The water filter won't stop spraying.", "Our water softener cannot stop overflowing.", "The water pump won't stop leaking.",
  "I have a water leak from the gas hot water heater.", "There is a drip leaking from my gas central heating boiler.", "Water is leaking from our gas combi boiler.",
  "Rain is leaking around the gas flue.",
  "The propane regulator was hissing last month, but it was repaired and is safe now.", "The gas pipe ruptured last year; it was replaced and passed inspection.",
  "There was a leak in the propane hose yesterday; it is repaired now.",
  "The sewer backed up last week; it was cleared and everything is dry.", "Our toilet overflowed yesterday, but it is fixed now.",
  "The gas pipe is releasing gas into the room.", "The gas meter was damaged and is now hissing.", "Fuel is spraying from our propane line.",
  "The kitchen is burning and we are leaving.", "The gas leak detector needs new batteries.", "The carbon monoxide alarm was replaced last month; nothing is sounding.",
];

// Gas, fire and breathing phrasings main's life-safety patterns miss. Life safety is identical to main by construction
// (coordinator on #176); the voice model's own severity and the prompt's leave-now rule cover these. The ratchet checks
// they stay exactly as main has them.
export const MAIN_LIFE_SAFETY_MISSES = [
  "Fuel is spraying from our propane line.",
  "Gas is escaping from the meter.",
  "I hear a whistle from the gas meter and feel gas blowing out.",
  "Natural gas is venting into the kitchen.",
  "No one can breathe in here.",
  "The gas line has split open.",
  "The gas line won't stop leaking.",
  "The gas line won’t stop leaking.",
  "The gas meter is spewing fuel.",
  "The gas pipe has a leak.",
  "The gas pipe is releasing gas into the room.",
  "The gas pipe ruptured.",
  "The kitchen is burning and we are leaving.",
  "The natural gas line is hissing.",
  "The propane connection blew apart.",
  "The propane cylinder is leaking.",
  "The propane hose snapped and fuel is coming out.",
  "The propane tank leaks whenever I open it.",
  "There is a leak in the propane line.",
  "There is hissing from the gas meter.",
];
