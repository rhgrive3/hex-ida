// Kept dependency-free so the inference Worker does not bundle browser analysis engines.
export const AI_TOOL_NAMES = Object.freeze([
  'search_functions', 'search_strings', 'resolve_objc_dispatch', 'get_function', 'get_current_function', 'get_selection_context',
  'inspect_function_region', 'get_xrefs', 'get_callers', 'get_callees', 'get_semantic_facts',
  'decompile_function', 'get_cfg', 'find_field_reads', 'find_field_writes', 'find_global_accesses',
  'trace_value', 'slice_backward', 'slice_forward', 'find_thresholds', 'verify_field_update',
  'get_related_functions', 'find_constant', 'find_paths', 'explain_evidence', 'symbolic_execute',
  'lookup_known_function', 'lookup_signature', 'compare_functions', 'project_search',
  'get_observation_detail', 'get_evidence_detail',
  'get_runtime_observations', 'verify_runtime_hypothesis', 'get_binary_diff',
  'verify_edge_feasibility', 'verify_bounded_equivalence', 'verify_patch_equivalence',
]);

// Installed by scoped-analysis.js only when the host has the query API.
// REG-AI-SERVER-TOOL-PARITY keeps this list equal to its definitions.
export const SCOPED_AI_TOOL_NAMES = Object.freeze([
  'inspect_demand_obligations', 'investigate_demand_precision', 'query_demand_precision',
  'resume_demand_precision', 'explain_demand_result', 'replay_demand_result',
  'inspect_task_idiom_view', 'inspect_conditional_model', 'check_loop_invariant',
  'inspect_async_event_order', 'portable_integer_checks', 'inspect_objc_block_captures',
  'inspect_investigation_frontier', 'inspect_physical_type_evidence', 'query_scoped_interprocedural_flow',
  'inspect_abi_input_bindings', 'inspect_abi_placement_evidence', 'explain_transform_proof_chain',
  'reconcile_captured_runtime_observations', 'explain_knowledge_matches', 'inspect_apple_pointer_site',
  'get_scoped_analysis_capabilities', 'query_semantic_flow', 'resume_semantic_flow',
  'resolve_dispatch_targets', 'describe_memory_objects', 'explain_scoped_reference_slice',
  'replay_scoped_reference_slice', 'inspect_scoped_call_graph', 'resume_scoped_call_graph',
  'list_range_value_ids', 'refine_value_facts', 'query_function_summaries',
  'resume_function_summaries', 'export_evidence_slice', 'replay_evidence_slice',
  'cancel_scoped_query',
]);
