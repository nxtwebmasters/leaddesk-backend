import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apiPrefix,
  flavorFromBaseUrl,
  flavorFromServerInfo,
  flavorOverride,
  textToAdf,
  toJiraDateTime,
  toRichText,
  userIdOf,
  userRef,
} from '../src/modules/intake/connectors/jira/jira-flavor.ts';
import {
  buildFieldValue,
  missingRequiredFields,
  normalizeCreateMeta,
  unsupportedRequiredFields,
} from '../src/modules/intake/connectors/jira/jira-fields.ts';
import {
  buildDuplicateJql,
  rankDuplicates,
  similarity,
  tokenize,
} from '../src/modules/intake/connectors/jira/jira-duplicates.ts';

// ---------- flavor ----------

test('flavor detection prefers the override, then serverInfo, then the host name', () => {
  assert.equal(flavorOverride('data_center'), 'DATA_CENTER');
  assert.equal(flavorOverride('AUTO'), null);
  assert.equal(flavorOverride(undefined), null);
  assert.equal(flavorFromServerInfo('Cloud'), 'CLOUD');
  assert.equal(flavorFromServerInfo('Server'), 'DATA_CENTER');
  assert.equal(flavorFromServerInfo(null), null);
  assert.equal(flavorFromBaseUrl('https://acme.atlassian.net'), 'CLOUD');
  assert.equal(flavorFromBaseUrl('https://jira.acme.internal:8443'), 'DATA_CENTER');
});

test('flavor changes api version, user references and rich text', () => {
  assert.equal(apiPrefix('CLOUD'), '/rest/api/3');
  assert.equal(apiPrefix('DATA_CENTER'), '/rest/api/2');
  assert.deepEqual(userRef('CLOUD', 'abc'), { accountId: 'abc' });
  assert.deepEqual(userRef('DATA_CENTER', 'jdoe'), { name: 'jdoe' });
  assert.equal(userIdOf('CLOUD', { accountId: 'abc', name: 'x' }), 'abc');
  assert.equal(userIdOf('DATA_CENTER', { name: 'jdoe', key: 'JIRAUSER1' }), 'jdoe');
  assert.equal(toRichText('DATA_CENTER', 'a\r\nb'), 'a\nb');
  const adf = toRichText('CLOUD', 'one\n\ntwo');
  assert.equal(adf.type, 'doc');
  assert.equal(adf.content.length, 2);
  assert.equal(textToAdf('').content.length, 1);
});

test('toJiraDateTime formats an offset and rejects bad input', () => {
  assert.equal(toJiraDateTime('2026-12-04T10:00:00Z'), '2026-12-04T10:00:00.000+0000');
  assert.equal(toJiraDateTime('not a date'), null);
});

// ---------- create screen fields ----------

const cloudMeta = {
  fields: [
    { fieldId: 'summary', name: 'Summary', required: true, schema: { type: 'string', system: 'summary' } },
    { fieldId: 'project', name: 'Project', required: true, schema: { type: 'project' } },
    {
      fieldId: 'priority',
      name: 'Priority',
      required: false,
      schema: { type: 'priority', system: 'priority' },
      allowedValues: [{ id: '2', name: 'High' }, { id: '3', name: 'Medium' }],
    },
    { fieldId: 'duedate', name: 'Due date', required: false, schema: { type: 'date' } },
    { fieldId: 'assignee', name: 'Assignee', required: false, schema: { type: 'user', system: 'assignee' } },
    {
      fieldId: 'components',
      name: 'Components',
      required: true,
      schema: { type: 'array', items: 'component', system: 'components' },
      allowedValues: [{ id: '10', name: 'Web' }, { id: '11', name: 'API' }],
    },
    {
      fieldId: 'customfield_10020',
      name: 'Sprint',
      required: false,
      schema: { type: 'array', custom: 'com.pyxis.greenhopper.jira:gh-sprint' },
    },
    { fieldId: 'customfield_10100', name: 'Story points', required: false, schema: { type: 'number', custom: 'x:float' } },
    { fieldId: 'customfield_10200', name: 'Notes', required: false, schema: { type: 'string', custom: 'x:textarea' } },
    {
      fieldId: 'customfield_10300',
      name: 'Region',
      required: true,
      schema: { type: 'option-with-child', custom: 'x:cascadingselect' },
      allowedValues: [{ id: '1', value: 'EU', children: [{ id: '11', value: 'DE' }] }],
    },
    { fieldId: 'customfield_10400', name: 'Weird', required: true, schema: { type: 'any', custom: 'x:something' } },
    { fieldId: 'customfield_10500', name: 'Epic Link', required: false, schema: { type: 'any', custom: 'com.pyxis.greenhopper.jira:gh-epic-link' } },
  ],
};

test('normalizeCreateMeta handles the new fields[] shape and hides managed and sprint fields', () => {
  const descs = normalizeCreateMeta(cloudMeta);
  const ids = descs.map((d) => d.id);
  assert.ok(!ids.includes('summary'));
  assert.ok(!ids.includes('project'));
  assert.ok(!ids.includes('customfield_10020'));
  // required first
  assert.equal(descs[0].required, true);
  const by = Object.fromEntries(descs.map((d) => [d.id, d]));
  assert.equal(by.priority.kind, 'priority');
  assert.equal(by.components.kind, 'component');
  assert.equal(by.components.multiple, true);
  assert.equal(by.customfield_10100.kind, 'number');
  assert.equal(by.customfield_10200.kind, 'textarea');
  assert.equal(by.customfield_10300.kind, 'cascade');
  assert.equal(by.customfield_10300.options[0].children[0].name, 'DE');
  assert.equal(by.customfield_10500.kind, 'epicLink');
  assert.equal(by.customfield_10400.supported, false);
  assert.ok(by.customfield_10400.hint);
});

test('normalizeCreateMeta handles the Data Center values[] and legacy expand shapes', () => {
  const values = normalizeCreateMeta({
    values: [{ fieldId: 'duedate', name: 'Due date', required: false, schema: { type: 'date' } }],
  });
  assert.equal(values[0].kind, 'date');

  const legacy = normalizeCreateMeta({
    projects: [
      {
        issuetypes: [
          {
            fields: {
              summary: { name: 'Summary', required: true, schema: { type: 'string' } },
              labels: { name: 'Labels', required: false, schema: { type: 'array', items: 'string' } },
              environment: { name: 'Environment', required: false, schema: { type: 'string' } },
              fixVersions: {
                name: 'Fix versions',
                required: false,
                schema: { type: 'array', items: 'version' },
                allowedValues: [{ id: '5', name: '1.0' }],
              },
            },
          },
        ],
      },
    ],
  });
  const ids = legacy.map((d) => d.id);
  assert.deepEqual(ids.sort(), ['environment', 'fixVersions']);
  assert.equal(legacy.find((d) => d.id === 'environment').kind, 'textarea');
  assert.equal(legacy.find((d) => d.id === 'fixVersions').kind, 'version');
  assert.deepEqual(normalizeCreateMeta(null), []);
});

test('fields that cannot be set are skipped', () => {
  const descs = normalizeCreateMeta({
    fields: [{ fieldId: 'created', name: 'Created', required: false, schema: { type: 'datetime' }, operations: [] }],
  });
  assert.equal(descs.length, 1); // empty operations list means no restriction was reported
  const restricted = normalizeCreateMeta({
    fields: [{ fieldId: 'created', name: 'Created', required: false, schema: { type: 'datetime' }, operations: ['add'] }],
  });
  assert.equal(restricted.length, 0);
});

const descs = normalizeCreateMeta(cloudMeta);
const field = (id) => descs.find((d) => d.id === id);
const cloud = { flavor: 'CLOUD', toRichText: (t) => toRichText('CLOUD', t), toDateTime: toJiraDateTime };
const dc = { flavor: 'DATA_CENTER', toRichText: (t) => toRichText('DATA_CENTER', t), toDateTime: toJiraDateTime };

test('buildFieldValue maps each field kind to the shape Jira expects', () => {
  assert.deepEqual(buildFieldValue(field('priority'), 'High', cloud), { id: '2' });
  assert.deepEqual(buildFieldValue(field('priority'), '3', cloud), { id: '3' });
  assert.deepEqual(buildFieldValue(field('components'), ['10', 'API'], cloud), [{ id: '10' }, { id: '11' }]);
  assert.equal(buildFieldValue(field('customfield_10100'), '5', cloud), 5);
  assert.equal(buildFieldValue(field('customfield_10100'), 'abc', cloud), undefined);
  assert.equal(buildFieldValue(field('duedate'), '2026-12-31', cloud), '2026-12-31');
  assert.equal(buildFieldValue(field('duedate'), '31/12/2026', cloud), undefined);
  assert.deepEqual(buildFieldValue(field('customfield_10300'), { parent: '1', child: '11' }, cloud), { id: '1', child: { id: '11' } });
  assert.deepEqual(buildFieldValue(field('customfield_10300'), { parent: 'EU' }, cloud), { id: '1' });
  assert.equal(buildFieldValue(field('customfield_10500'), 'proj-9', cloud), 'PROJ-9');
});

test('buildFieldValue uses accountId on Cloud and name on Data Center, and ADF only on Cloud', () => {
  assert.deepEqual(buildFieldValue(field('assignee'), 'abc', cloud), { accountId: 'abc' });
  assert.deepEqual(buildFieldValue(field('assignee'), 'jdoe', dc), { name: 'jdoe' });
  const cloudNotes = buildFieldValue(field('customfield_10200'), 'hello', cloud);
  assert.equal(cloudNotes.type, 'doc');
  assert.equal(buildFieldValue(field('customfield_10200'), 'hello', dc), 'hello');
});

test('buildFieldValue ignores empty input and unsupported fields', () => {
  assert.equal(buildFieldValue(field('priority'), '', cloud), undefined);
  assert.equal(buildFieldValue(field('components'), [], cloud), undefined);
  assert.equal(buildFieldValue(field('customfield_10400'), 'x', cloud), undefined);
});

test('required field checks respect defaults and unsupported fields', () => {
  const missing = missingRequiredFields(descs, { components: ['10'] }).map((d) => d.id);
  assert.deepEqual(missing, ['customfield_10300']);
  assert.deepEqual(missingRequiredFields(descs, { components: ['10'], customfield_10300: { parent: '1' } }), []);
  assert.deepEqual(unsupportedRequiredFields(descs).map((d) => d.id), ['customfield_10400']);

  const withDefault = normalizeCreateMeta({
    fields: [{ fieldId: 'duedate', name: 'Due', required: true, hasDefaultValue: true, schema: { type: 'date' } }],
  });
  assert.deepEqual(missingRequiredFields(withDefault, {}), []);
});

// ---------- duplicates ----------

test('tokenize drops short words and noise', () => {
  assert.deepEqual(tokenize('The login page is broken for iOS users!'), ['login', 'page', 'broken', 'ios', 'users']);
});

test('similarity is high for near matches and zero for unrelated text', () => {
  assert.ok(similarity('Login page crashes on submit', 'Login page crashes when submitting') >= 0.5);
  assert.equal(similarity('Login page crashes', 'Invoice export totals'), 0);
  assert.equal(similarity('', 'anything'), 0);
});

test('buildDuplicateJql scopes to the project, includes the key and escapes quotes', () => {
  const jql = buildDuplicateJql({ projectKey: 'ENG', title: 'Checkout "button" misaligned on mobile', sourceKey: 'FB-42' });
  assert.ok(jql.startsWith('project = "ENG" AND ('));
  assert.ok(jql.includes('text ~ "\\"FB-42\\""'));
  assert.ok(jql.includes('ORDER BY updated DESC'));
  assert.ok(!jql.includes('"button"'));
  assert.equal(buildDuplicateJql({ projectKey: 'ENG', title: 'a b' }), 'project = "ENG" ORDER BY updated DESC');
});

test('rankDuplicates puts source-key matches first and filters weak matches', () => {
  const issues = [
    { key: 'ENG-1', summary: 'Checkout button misaligned on mobile', status: 'To Do', assignee: null, url: null, descriptionText: null },
    { key: 'ENG-2', summary: 'Totally different invoice export', status: 'Done', assignee: null, url: null, descriptionText: null },
    { key: 'ENG-3', summary: 'Unrelated title', status: 'To Do', assignee: 'A', url: null, descriptionText: 'Created from FB-42' },
  ];
  const ranked = rankDuplicates({ title: 'Checkout button misaligned on mobile screens', key: 'FB-42' }, issues);
  assert.deepEqual(ranked.map((r) => r.key), ['ENG-3', 'ENG-1']);
  assert.equal(ranked[0].strong, true);
  assert.ok(ranked[0].score >= 0.95);
  assert.equal(ranked[1].strong, false);
  assert.equal(rankDuplicates({ title: 'x', key: null }, issues, { limit: 1 }).length <= 1, true);
});
