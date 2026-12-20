-- The compiled BPMN element of each exposure row (issue #1563). Exposure rows store the AUTHORED node
-- id, but agent jobs are typed by the compiled positional element (`<type>@n0_task`), so the evaluation
-- report needs the element to join an exposure to its activation exactly. NULL on rows recorded before
-- this column existed: their activation is reported as unknown, never as "not exposed".
ALTER TABLE compute_guidance_exposures ADD COLUMN element_id TEXT;
