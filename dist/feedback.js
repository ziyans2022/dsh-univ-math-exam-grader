import { scopeStudents } from "./state.js";
export const ERROR_PHASES = [
    'reading',
    'comprehension',
    'transformation',
    'execution',
    'encoding',
];
export const ERROR_NATURES = ['slip', 'misconception', 'gap'];
export const DEFAULT_PHASE = {
    'pattern-missed': 'transformation',
    'wrong-variable': 'comprehension',
    'wrong-end-form': 'encoding',
    algebraic: 'execution',
    sign: 'execution',
    definition: 'comprehension',
};
export const DEFAULT_NATURE = {
    'pattern-missed': 'gap',
    'wrong-variable': 'misconception',
    'wrong-end-form': 'slip',
    algebraic: 'slip',
    sign: 'slip',
    definition: 'misconception',
};
export function inferPhase(errorType, explicit) {
    if (explicit && ERROR_PHASES.includes(explicit))
        return explicit;
    return errorType ? DEFAULT_PHASE[errorType] : undefined;
}
export function inferNature(errorType, explicit) {
    if (explicit && ERROR_NATURES.includes(explicit))
        return explicit;
    return errorType ? DEFAULT_NATURE[errorType] : undefined;
}
function accumulateEntry(agg, errorType, phase, nature) {
    if (!errorType && !phase && !nature)
        return;
    agg.totalErrors++;
    if (errorType)
        agg.byType[errorType] = (agg.byType[errorType] ?? 0) + 1;
    const p = inferPhase(errorType, phase);
    const n = inferNature(errorType, nature);
    if (p)
        agg.byPhase[p] = (agg.byPhase[p] ?? 0) + 1;
    if (n)
        agg.byNature[n] = (agg.byNature[n] ?? 0) + 1;
}
export function buildClassAnalytics(state) {
    const agg = { byType: {}, byPhase: {}, byNature: {}, totalErrors: 0 };
    for (const s of scopeStudents(state)) {
        for (const g of Object.values(s.grades)) {
            if (g.error_type || g.phase || g.nature) {
                accumulateEntry(agg, g.error_type, g.phase, g.nature);
            }
            else if (g.steps && g.steps.length > 0) {
                for (const st of g.steps) {
                    if (st.error_type)
                        accumulateEntry(agg, st.error_type, undefined, undefined);
                }
            }
        }
    }
    return agg;
}
export function buildStudentWeakmap(student) {
    const map = new Map();
    const add = (et, ph, na) => {
        if (!et)
            return;
        const key = et;
        const cur = map.get(key);
        if (cur) {
            cur.occurrences++;
        }
        else {
            map.set(key, {
                error_type: et,
                occurrences: 1,
                phase: inferPhase(et, ph) ?? 'execution',
                nature: inferNature(et, na) ?? 'slip',
            });
        }
    };
    for (const g of Object.values(student.grades)) {
        if (g.error_type)
            add(g.error_type, g.phase, g.nature);
        else if (g.steps)
            for (const st of g.steps)
                add(st.error_type);
    }
    return [...map.values()].sort((a, b) => b.occurrences - a.occurrences);
}
