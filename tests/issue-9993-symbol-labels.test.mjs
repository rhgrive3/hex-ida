// #9993, frozen 351/352: standalone entry point, unrelated to the #5250 cap tests.
// Replayed with only js/symbols.js varied (round41Evidence, six cases in file order):
//   prior 9cb659c  ------     source 351 38e347e  +-++--     source 352 8b6b714  -++-++
//   main  022b661  ++++--     previous PR 68d21ea +++++-     tested 018aa4c      ++++++
// Cases 1–4 reproduce prior failures but are retention controls vs. the previous PR.
// Case 5 also passed on the previous PR. Only case 6 detects the R41 repair.
import '../docs/audit/repro-pr-9993-symbol-labels.mjs';
