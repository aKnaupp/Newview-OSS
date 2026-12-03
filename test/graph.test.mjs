import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parse } from 'yaml'

const spec = new URL('../spec/v1/', import.meta.url)
const read = relative => readFileSync(new URL(relative, spec), 'utf8')
const api = parse(read('examples/guide.newview.yaml'))
const web = parse(read('examples/web.newview.yaml'))
const expected = JSON.parse(read('fixtures/navigation.json'))

function record(records, id) {
  const matches = records.filter(item => item.id === id)
  assert.equal(matches.length, 1, `Expected one record with ID ${id}`)
  return matches[0]
}

// These fixtures exercise a composition of two leaf flows. Read their authored
// lists directly, so adding a step to a participant needs no edit to the origin.
function composition(origin, participants) {
  const flow = record(origin.flows, expected.origin.flow)
  return flow.sequence.flatMap(link => {
    const owner = participants.find(guide => guide.repo === link.repo && guide.id === link.guide)
    assert.ok(owner, `Unknown participant ${link.repo}/${link.guide}`)
    return record(owner.flows, link.flow).steps.map(step => {
      record(owner.steps, step)
      return { repo: owner.repo, guide: owner.id, step }
    })
  })
}

test('the origin orders complete participant flows, including a new frontend step', () => {
  const originFlow = record(api.flows, expected.origin.flow)
  assert.deepEqual(api.entry, originFlow.sequence[0])
  assert.equal(originFlow.sequence[0].repo, web.repo)
  assert.deepEqual(composition(api, [api, web]), expected.walkthrough)

  const updatedWeb = structuredClone(web)
  const edit = expected.participantEdit
  const webFlow = record(updatedWeb.flows, originFlow.sequence[0].flow)
  const index = webFlow.steps.indexOf(edit.before)
  assert.notEqual(index, -1)
  webFlow.steps.splice(index, 0, edit.insert.id)
  updatedWeb.steps.push(edit.insert)
  const actual = composition(api, [api, updatedWeb])
  assert.deepEqual(actual.map(({ repo, step }) => `${repo}/${step}`), edit.expectedOrder)
})

test('a detour has an addressable return position down to the selected block', () => {
  const { from, into, steps, returnTo, finish } = expected.detour
  const caller = record(api.steps, from.step)
  assert.equal(from.repo, api.repo)
  assert.equal(from.guide, api.id)
  assert.ok(record(api.flows, from.flow).steps.includes(from.step))
  assert.ok(caller.refs.includes(from.ref))
  assert.ok(api.refs[from.ref])
  assert.deepEqual(into, { repo: api.repo, guide: api.id, flow: caller.relatedFlows[0] })
  assert.deepEqual(record(api.flows, into.flow).steps, steps)
  assert.equal(finish, 'map-with-return')
  assert.deepEqual(returnTo, from)
  assert.notEqual(from.ref, caller.branch.at, 'Return must retain the selected block even when it is not the branch condition')
})

test('the denied path ends at the fork and the allowed path reaches its named outcome', () => {
  const step = record(api.steps, expected.branch.step)
  assert.ok(step.refs.includes(step.branch.at))
  assert.equal(step.branch.at, expected.branch.at)
  assert.equal(step.branch.choices.length, expected.branch.paths.length)
  for (const path of expected.branch.paths) {
    const choice = record(step.branch.choices, path.choice)
    if (!path.steps.length) {
      assert.equal(choice.outcome, path.outcome)
      assert.equal(choice.to, undefined)
    } else {
      assert.equal(choice.to, path.steps[0])
      const endpoint = record(api.steps, choice.to)
      assert.equal(endpoint.outcome, path.outcome)
      assert.equal(endpoint.next, undefined)
    }
  }
  const viewer = record(api.scenarios, 'viewer')
  assert.equal(viewer.entryStep, step.id)
  assert.deepEqual(viewer.choices, [{ step: step.id, choice: 'denied' }])
})
