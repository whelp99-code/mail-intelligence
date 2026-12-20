import assert from "node:assert/strict";
import test from "node:test";
import { matchMessageToMasters } from "../src/application/work-links.js";
import { resolveProject } from "../src/domain/precision-classifier.js";

const projects = [
  { id: 11, name: "성수 본사", status: "active", aliases: [] },
  { id: 22, name: "판교 센터", status: "active", aliases: [] },
];
const masters = [
  { objectType: "engagement", externalId: "seongsu", name: "성수 본사" },
  { objectType: "engagement", externalId: "pangyo", name: "판교 센터" },
];
const parenthetical = "성수 본사 (판교 센터 건과는 별도 계약) 견적서를 보내주세요.";

test("precision-classifier keeps only the project outside an excluding parenthetical", () => {
  const resolved = resolveProject({ subject: "견적", body: parenthetical }, projects);
  assert.equal(resolved.projectResolution, "confirmed");
  assert.equal(resolved.primaryProjectId, 11);
});

test("work-links keeps only the master outside an excluding parenthetical", () => {
  assert.equal(matchMessageToMasters({ id: "m1", body: parenthetical }, [masters[0]]).length, 1);
  assert.deepEqual(matchMessageToMasters({ id: "m2", body: parenthetical }, [masters[1]]), []);
});

test("precision-classifier negation still excludes the named project", () => {
  assert.equal(resolveProject({ body: "성수 본사 건과는 별도 계약" }, projects).primaryProjectId, null);
  assert.equal(resolveProject({ body: "판교 센터는 제외합니다." }, [projects[1]]).primaryProjectId, null);
});

test("work-links negation still excludes the named master", () => {
  assert.deepEqual(matchMessageToMasters({ body: "성수 본사 건과는 별도 계약입니다." }, masters), []);
  assert.deepEqual(matchMessageToMasters({ body: "성수본사 건은 제외합니다." }, [masters[0]]), []);
});

test("precision-classifier whitespace variants still match the project", () => {
  for (const body of ["성수 본사 견적서를 보내주세요.", "성수  본사 견적서를 보내주세요.", "성수본사 견적서를 보내주세요."]) {
    assert.equal(resolveProject({ body }, [projects[0]]).primaryProjectId, 11, body);
  }
});

test("work-links whitespace variants still match the master", () => {
  for (const body of ["성수 본사 견적서를 보내주세요.", "성수본사 견적서를 보내주세요."]) {
    const hits = matchMessageToMasters({ body }, [masters[0]]);
    assert.equal(hits.length, 1, body);
    assert.equal(hits[0].externalId, "seongsu");
  }
});

const selfExclusions = [
  "성수 본사 (제외)",
  "성수 본사 (건과는 별도 계약)",
  "성수 본사 (성수 본사 제외)",
];

test("precision-classifier does not adopt a site named only to exclude itself", () => {
  for (const body of selfExclusions) {
    const resolved = resolveProject({ body }, projects);
    assert.equal(resolved.primaryProjectId, null, body);
    assert.notEqual(resolved.projectResolution, "confirmed", body);
  }
});

test("work-links does not adopt a master named only to exclude itself", () => {
  for (const body of selfExclusions) {
    assert.deepEqual(matchMessageToMasters({ body }, masters), [], body);
  }
});

test("a packed site inside an excluding parenthetical is not adopted", () => {
  const body = "성수본사 (판교센터 건과는 별도 계약) 견적서를 보내주세요.";
  assert.equal(resolveProject({ body }, projects).primaryProjectId, 11);
  assert.equal(matchMessageToMasters({ body }, [masters[0]]).length, 1);
  assert.deepEqual(matchMessageToMasters({ body }, [masters[1]]), []);
});

const hqProjects = [
  { id: 33, name: "본사", status: "active", aliases: [] },
  { id: 11, name: "성수 본사", status: "active", aliases: [] },
];
const hqMasters = [
  { objectType: "engagement", externalId: "hq", name: "본사" },
  { objectType: "engagement", externalId: "seongsu", name: "성수 본사" },
];

function keptIds(message, projectList, masterList) {
  const resolved = resolveProject(message, projectList);
  return {
    primary: resolved.primaryProjectId,
    links: masterList.flatMap((master) => (
      matchMessageToMasters(message, [master]).length ? [master.externalId] : []
    )),
  };
}

test("a separate-attachment note does not hide the site the owner must answer", () => {
  const message = { body: "성수 본사 견적 회신 부탁 (별도 첨부 참고)" };
  assert.equal(keptIds(message, projects, masters).primary, 11);
  assert.deepEqual(keptIds(message, projects, masters).links, ["seongsu"]);
});

test("a shorter known site stays visible when a longer site is the one excluded", () => {
  const message = { body: "본사 (성수 본사 제외) 견적 회신 부탁드립니다." };
  assert.equal(keptIds(message, hqProjects, hqMasters).primary, 33);
  assert.deepEqual(keptIds(message, hqProjects, hqMasters).links, ["hq"]);
});

test("a mark inside a person's name does not hide the site inside that parenthesis", () => {
  const message = { body: "회신 부탁드립니다. (김별도 경유, 성수 본사 견적)" };
  assert.equal(keptIds(message, projects, masters).primary, 11);
  assert.deepEqual(keptIds(message, projects, masters).links, ["seongsu"]);
});

test("a subject parenthesis excludes only the site named inside it", () => {
  const message = {
    subject: "성수 본사 (판교 센터 건과는 별도 계약) 견적",
    body: "회신 부탁드립니다.",
  };
  assert.equal(keptIds(message, projects, masters).primary, 11);
  assert.deepEqual(keptIds(message, projects, masters).links, ["seongsu"]);
});

test("an emoji before an excluded mention does not shift the hidden span", () => {
  const message = { body: "🔥 성수 본사 (판교 센터 건과는 별도 계약) 견적서를 보내주세요." };
  assert.equal(keptIds(message, projects, masters).primary, 11);
  assert.deepEqual(keptIds(message, projects, masters).links, ["seongsu"]);
});

test("a note that names no project keeps both sites the owner must answer", () => {
  const message = { body: "성수 본사 및 판교 센터 (별도 참고 없음) 둘 다 회신 부탁드립니다." };
  const resolved = resolveProject(message, projects);
  assert.equal(resolved.primaryProjectId, null);
  assert.equal(resolved.projectResolution, "review_required");
  assert.deepEqual(keptIds(message, projects, masters).links.sort(), ["pangyo", "seongsu"]);
});
