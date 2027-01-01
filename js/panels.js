/* Conflict-resistant public panel boundary.
 * The historical panel implementation remains byte-for-byte in panels-base.js.
 * Architecture-neutral query-driven panels are explicit overrides so
 * first-party UI does not duplicate backend/query lifecycle policy. */
// Preserve the approved facade surface. Internal ordinary bookmark editor
// helpers are exported from panels-base for direct tests, not public panels.
export {
  RELIABILITY, applySemantic, instructionMenu, reliabilityClass, reliabilityWord,
  showAccuracyNotes, showAddressInfo, showAppMap, showBlockDetail, showCallGraph,
  showCandidateWhy, showChapter, showClass, showDataTable, showDetail,
  showFeatures, showFileInfo, showFunctionReport, showGlossary, showHelp,
  showInvestigate, showJump, showLearn, showPinned, showSampleGuide,
  showSections, showStructure, showSubsystem, showTerm, showValueFlow, showWelcome,
} from './panels-base.js';
export { showFunctions, showFunctionSummary } from './ui/panels/function-analysis.js';
export { showStrings, showXrefs } from './ui/panels/navigation.js';
export { showField } from './ui/panels/field-access.js';
export { showDataTables } from './ui/panels/schema-recovery.js';
export { showSearch } from './ui/panels/search.js';
export { showCandidates, showOverview } from './ui/panels/investigation.js';
export { showSettings } from './ui/panels/settings.js';
