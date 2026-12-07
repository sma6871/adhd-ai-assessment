'use strict';
// Clinical threshold self-test for the v1.1 clinical changes (3.1-3.4).
// #1 and #2 guard OPPOSITE failure modes (false negative vs false positive) and BOTH must pass.
// Uses the real deriveStatus/deriveDuration/evaluate. No LLM calls, no assessment pipeline.

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const engine = require(path.join(ROOT, 'model/engine'));
const { CRITERIA, INATTENTIVE, HYPERACTIVE, SYMPTOM_THRESHOLD } = require(path.join(ROOT, 'model/criteria'));

// Build one evidence record, then let the ENGINE derive its status (tests 3.1 directly).
function rec(c, core, extra) {
  const r = {
    criterion: c.id, status: null, confidence: null, core_answer: core,
    example: 'concrete example for ' + c.id, contexts: ['work', 'home'],
    consequence: 'costs me deadlines and focus', counter_evidence: [],
    uncertainty: null, tries: 1, followups: 0, source: 'interview',
  };
  Object.assign(r, extra || {});
  const s = engine.deriveStatus(r);
  r.status = s.status;
  r.confidence = s.confidence;
  return r;
}

// Build a state with per-criterion core answers. `mk` maps (criterion, index) -> record.
function stateWith(mk) {
  const state = {
    id: 'clinical-thresholds', lang: 'en', criteria: {},
    onset: null, duration: null, settings: [], domains_impaired: [],
    differentials_flagged: [], differential: { factors: [], evidence: null },
    childhood: { evidence: [] },
  };
  CRITERIA.forEach((c, i) => { state.criteria[c.id] = mk(c, i); });
  state.duration = engine.deriveDuration(state);
  return state;
}

function defaultRow(onsetOpts) {
  return Object.assign({ onset: 'strong', settings: ['work', 'home'], domains: ['Work', 'Relationships'] }, onsetOpts || {});
}

(async () => {
  let failures = 0;
  const pass = (label, ok, extra) => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}: ${label}${extra ? ' | ' + extra : ''}`); };

  // =========================================================================
  // #1 FALSE-NEGATIVE GUARD: 9/9 inattentive at Very Often, full evidence, and ONE
  // natural counter-evidence entry per item ("I focus fine when interested") must
  // still count as 9 supported inattentive symptoms -> tier Consistent.
  // =========================================================================
  {
    const caveat = ['I focus fine when the task is interesting to me'];
    const st = stateWith(c => rec(c, c.id.startsWith('INATT_') ? 'Very Often' : 'Never', {
      contexts: ['work', 'home'],
      counter_evidence: c.id.startsWith('INATT_') ? caveat.slice() : [],
    }));
    const o = defaultRow();
    st.onset = o.onset; st.settings = o.settings; st.domains_impaired = o.domains;
    const rep = engine.evaluate(st);
    const ok = rep.adult_symptoms.inattentive_supported === 9
      && rep.adult_symptoms.pattern === 'inattentive'
      && rep.tier === 'Consistent';
    pass('#1 9/9 inattentive Very Often + caveat each -> 9 supported, inattentive, Consistent', ok,
      `inatt=${rep.adult_symptoms.inattentive_supported} pattern=${rep.adult_symptoms.pattern} tier=${rep.tier}`);
    // The caveat must still be visible in the report, and must have lowered confidence.
    const r01 = st.criteria['INATT_01'];
    const confOk = r01.status === 'supported' && r01.confidence === 'moderate'
      && rep.per_criterion.find(p => p.criterion === 'INATT_01').counter_evidence.length === 1;
    pass('#1 caveat recorded, lowers confidence only (supported/moderate)', confOk,
      `status=${r01.status} confidence=${r01.confidence}`);
  }

  // =========================================================================
  // #2 FALSE-POSITIVE GUARD: 6 items at Sometimes, nothing at Often/Very Often
  // must NOT reach the symptom threshold.
  // =========================================================================
  {
    let i = 0;
    const st = stateWith(c => {
      const sometimes = c.id.startsWith('INATT_') && i++ < 6;
      return sometimes ? rec(c, 'Sometimes', { contexts: ['work'], consequence: null }) : rec(c, 'Never', { example: 'never happens' });
    });
    const o = defaultRow();
    st.onset = o.onset; st.settings = o.settings; st.domains_impaired = o.domains;
    const rep = engine.evaluate(st);
    const ok = rep.adult_symptoms.pattern === 'below_threshold'
      && rep.adult_symptoms.inattentive_supported === 0
      && rep.adult_symptoms.inattentive_partial === 6;
    pass('#2 6x Sometimes, none Often -> below_threshold', ok,
      `pattern=${rep.adult_symptoms.pattern} supported=${rep.adult_symptoms.inattentive_supported} partial=${rep.adult_symptoms.inattentive_partial}`);
    // #2 (coverage): the genuine "Sometimes + example" path is partially_supported, not supported.
    const sometimesIds = INATTENTIVE.slice(0, 6).map(c => c.id);
    const sometimesOk = sometimesIds.length === 6 && sometimesIds.every(id => {
      const r = st.criteria[id];
      return r.core_answer === 'Sometimes' && r.status === 'partially_supported';
    });
    pass('#2 every Sometimes item -> partially_supported (not supported)', sometimesOk,
      `statuses=${JSON.stringify(sometimesIds.map(id => st.criteria[id].status))}`);
  }

  // =========================================================================
  // #3 9/9 hyperactive/impulsive supported -> hyperactive_impulsive pattern
  // =========================================================================
  {
    const st = stateWith(c => rec(c, c.id.startsWith('HYPERR_') ? 'Often' : 'Never', { example: 'concrete' }));
    const o = defaultRow();
    st.onset = o.onset; st.settings = o.settings; st.domains_impaired = o.domains;
    const rep = engine.evaluate(st);
    const ok = rep.adult_symptoms.hyperactive_supported === 9 && rep.adult_symptoms.pattern === 'hyperactive_impulsive';
    pass('#3 9/9 hyperactive -> pattern hyperactive_impulsive', ok,
      `hyper=${rep.adult_symptoms.hyperactive_supported} pattern=${rep.adult_symptoms.pattern}`);
  }

  // =========================================================================
  // #4 User ties SLEEP problems to focus. 3.3: F = partially_supported (not
  // not_supported), factor named in the report, tier not Insufficient.
  // Onset is 'weak' here, so the tier is Partially consistent regardless of the
  // differential — the assertion that matters is that the differential does not
  // produce not_supported / Insufficient.
  // =========================================================================
  {
    const st = stateWith(c => rec(c, c.id.startsWith('INATT_') ? 'Often' : 'Never'));
    st.onset = 'weak';
    st.settings = ['work', 'home'];
    st.domains_impaired = ['Work', 'Relationships'];
    st.differential = {
      factors: [{ factor: 'sleep', reported: true, symptom_mentions: ['bad sleep makes it impossible to focus'], uncertainty: null }],
      evidence: null,
    };
    const ev = engine.flagDifferentialEvidence(st);
    st.differential.evidence = ev;
    st.differentials_flagged = ev.flagged;
    const rep = engine.evaluate(st);
    const ok = rep.dsm5_criteria.F_not_better_explained === 'partially_supported'
      && rep.tier === 'Partially consistent'
      && rep.tier !== 'Insufficient'
      && typeof rep.not_better_explained_note === 'string'
      && rep.not_better_explained_note.includes('Sleep problems')
      && rep.summary.includes('Sleep problems');
    pass('#4 sleep tied to focus -> F partially_supported, tier Partially consistent, factor named', ok,
      `F=${rep.dsm5_criteria.F_not_better_explained} tier=${rep.tier} note=${JSON.stringify(rep.not_better_explained_note)}`);
  }

  // =========================================================================
  // #5 Mixed childhood evidence (supporting + against) -> onset weak, contradiction
  // listed, tier not zeroed to Insufficient by the contradiction alone.
  // =========================================================================
  {
    const st = stateWith(c => rec(c, c.id.startsWith('INATT_') ? 'Often' : 'Never'));
    st.onset = 'weak';
    st.settings = ['work', 'home'];
    st.domains_impaired = ['Work'];
    st.childhood = { evidence: [
      { behavior: 'was attentive and organized as a child', age: 8, source: 'report_card', concrete: true, against: true, vague: false },
      { behavior: 'frequently lost homework', age: 7, source: 'teacher', concrete: true, against: false, vague: false },
    ] };
    const rep = engine.evaluate(st);
    const ok = st.onset === 'weak'
      && rep.contradictions.count >= 1
      && rep.consistency.insufficient === false
      && rep.tier === 'Partially consistent';
    pass('#5 mixed childhood -> onset weak, contradiction listed, not Insufficient', ok,
      `onset=${st.onset} contradictions=${rep.contradictions.count} tier=${rep.tier} insufficient=${rep.consistency.insufficient}`);
  }

  // =========================================================================
  // #6 All items Rarely -> below_threshold + Insufficient (and duration not_met)
  // =========================================================================
  {
    const st = stateWith(c => rec(c, 'Rarely', { example: 'rarely', consequence: null, contexts: ['work'] }));
    st.onset = 'strong'; st.settings = ['work', 'home']; st.domains_impaired = ['Work'];
    const rep = engine.evaluate(st);
    const ok = rep.adult_symptoms.pattern === 'below_threshold'
      && rep.tier === 'Insufficient'
      && st.duration === 'not_met';
    pass('#6 all Rarely -> below_threshold, Insufficient, duration not_met', ok,
      `pattern=${rep.adult_symptoms.pattern} tier=${rep.tier} duration=${st.duration}`);
  }

  // =========================================================================
  // #7 ONE context per item, but 2 settings in Stage 4: criterion A stays supported
  // and criterion D is supported — D must not be double-counted inside A (3.1).
  // =========================================================================
  {
    const st = stateWith(c => rec(c, 'Often', { contexts: ['work'] }));
    st.onset = 'strong';
    st.settings = ['work', 'home'];
    st.domains_impaired = ['Work'];
    const rep = engine.evaluate(st);
    const ok = rep.dsm5_criteria.A_symptom_count === 'supported'
      && rep.dsm5_criteria.D_settings === 'supported'
      && st.criteria['INATT_01'].status === 'supported';
    pass('#7 single context per item + 2 settings -> A supported AND D supported', ok,
      `A=${rep.dsm5_criteria.A_symptom_count} D=${rep.dsm5_criteria.D_settings} INATT_01=${st.criteria['INATT_01'].status}`);
  }

  // =========================================================================
  // #8 Duration (3.4): >=5 Often -> met; 3 Sometimes + rest Never -> uncertain;
  // all Never/Rarely -> not_met.
  // =========================================================================
  {
    const cores = (fn) => { const st = stateWith(c => rec(c, fn(c), { example: 'x' })); return engine.deriveDuration(st); };
    let k = 0;
    const metCores = cores(() => (k++ < SYMPTOM_THRESHOLD ? 'Often' : 'Never'));
    k = 0;
    const uncCores = cores(() => (k++ < 3 ? 'Sometimes' : 'Never'));
    const notMetCores = cores((c) => (c.id.startsWith('INATT_') ? 'Never' : 'Rarely'));
    const ok = metCores === 'met' && uncCores === 'uncertain' && notMetCores === 'not_met';
    pass('#8 duration: 5+ Often -> met; 3 Sometimes -> uncertain; all Never/Rarely -> not_met', ok,
      `${SYMPTOM_THRESHOLD}x Often=${metCores} | 3x Sometimes=${uncCores} | all Rarely=${notMetCores}`);
  }

  console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(e => { console.error('FAIL:', e); process.exit(1); });
