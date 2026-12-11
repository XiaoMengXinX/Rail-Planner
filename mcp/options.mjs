// Comparing trip options {origin, destination, result, leave, reach}: `leave` and `reach` are the minutes the
// traveller leaves the origin and reaches the destination, access and egress included.

export const journeyKey = option => option.result.legs.map(leg => `${leg.trainIndex}:${leg.board}:${leg.alight}:${leg.originDay}`).join();

// Whether `a` leaves no earlier, arrives no later and changes no more than `b`, and is better in one of them.
export const dominates = (a, b) => a.leave >= b.leave && a.reach <= b.reach && a.result.transfers <= b.result.transfers
  && (a.leave > b.leave || a.reach < b.reach || a.result.transfers < b.result.transfers);

export const nonDominated = options => options.filter(option => !options.some(other => dominates(other, option)));

export const ORDER = {
  arrival: (a, b) => a.reach - b.reach || b.leave - a.leave || a.result.transfers - b.result.transfers,
  duration: (a, b) => (a.reach - a.leave) - (b.reach - b.leave) || a.reach - b.reach || a.result.transfers - b.result.transfers,
};
