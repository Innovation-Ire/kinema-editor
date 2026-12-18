import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPool, type Pool, transaction } from "./pool.ts";
import { migrate } from "./migrate.ts";
import { HostRepository, appendEvent, type Submission } from "./repository.ts";
import { SessionService } from "../security/sessions.ts";

const connectionString=process.env.HOST_TEST_DATABASE_URL;
// This suite requires real PostgreSQL. It never substitutes an in-memory SQL emulator.
test("native PostgreSQL restart, concurrency, fencing, atomic publication and revocable sessions",{skip:!connectionString},async()=>{
 const admin=createPool(connectionString!);
 const schema=`kinema_test_${randomUUID().replaceAll("-","")}`;
 let pool: Pool | undefined;
 try {
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url=new URL(connectionString!);url.searchParams.set("options",`-c search_path=${schema}`);
  pool=createPool(url.toString());
  await migrate(pool);await migrate(pool);
  let repository=new HostRepository(pool);
  const security=new SessionService(pool,{origin:"https://kinema.example",setupToken:"s".repeat(32)});
  const owner=await security.bootstrap({setupToken:"s".repeat(32),email:"owner@example.com",name:"Owner",password:"test correct horse battery"},"peer");
  await assert.rejects(security.bootstrap({setupToken:"s".repeat(32),email:"other@example.com",name:"Other",password:"test correct horse battery"},"peer"),/already configured/);
  const device1=await security.login("owner@example.com","test correct horse battery","Mac","peer");
  assert.equal((await pool.query("SELECT count(*) AS count FROM projects")).rows[0].count,"1");
  const device2=await security.login("owner@example.com","test correct horse battery","Browser","peer");
  assert.equal((await security.authenticateToken(device1.token)).userId,owner);
  const reloaded=await security.authenticateToken(device2.token);
  assert.equal(security.csrf(reloaded),device2.csrfToken);
  const restartedSecurity=new SessionService(pool,{origin:"https://kinema.example",setupToken:"s".repeat(32)});
  assert.equal(restartedSecurity.csrf(reloaded),device2.csrfToken);
  security.assertCsrf(new Request("https://kinema.example/api/editor/requests",{method:"POST",headers:{origin:"https://kinema.example","x-csrf-token":security.csrf(reloaded)}}),reloaded);
  await security.revoke(owner,device1.session.id);
  await assert.rejects(security.authenticateToken(device1.token),/revoked/);
  assert.equal((await security.authenticateToken(device2.token)).userId,owner);
  const stored=(await pool.query("SELECT token_hash,csrf_hash FROM host_device_sessions WHERE id=$1",[device2.session.id])).rows[0];
  assert.notEqual(stored.token_hash,device2.token);assert.notEqual(stored.csrf_hash,device2.csrfToken);
  await pool.query("INSERT INTO teams(id,name,slug,created_at) VALUES('team','Team','team',0)");
  await pool.query("INSERT INTO projects(id,team_id,name,created_at,updated_at) VALUES('project','team','Project',0,0)");
  const sequence=await repository.createSequence(owner,{projectId:"project",name:"Cut",width:1920,height:1080,rateNum:24000,rateDen:1001,startTimecode:"01:00:00:00",audioSampleRate:48000});
  await pool.query("INSERT INTO videos(id,project_id,kind,title,status,resolution_tier,version_stack_id,version_number,uploaded_by_id,created_at,updated_at) VALUES('source-video','project','raw','Source','ready','1080p','source-stack',1,$1,0,0)",[owner]);
  await pool.query("INSERT INTO comments(id,video_id,author_id,text,timestamp_seconds,created_at,updated_at) VALUES('original-comment','source-video',$1,'Please edit',12,0,0)",[owner]);
  const base: Submission={projectId:"project",sequenceId:String(sequence.id),requesterId:owner,action:"edit",idempotencyKey:"one",instructions:"Make a cut",expectedRevisionId:null,originalVideoId:"source-video",parentCommentId:"original-comment"};
  const [first,retry]=await Promise.all([repository.submit(base),repository.submit(base)]);
  assert.equal(first.id,retry.id);
  await assert.rejects(repository.submit({...base,instructions:"different"}),/different input/);
  await repository.submit({...base,idempotencyKey:"two"});
  const [claim1,claim2]=await Promise.all([repository.claim("worker-one"),repository.claim("worker-two")]);
  const active=claim1 ?? claim2;assert.ok(active);assert.equal([claim1,claim2].filter(Boolean).length,1);
  const oldLease=active.lease;
  await pool.query("UPDATE host_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[oldLease.id]);
  const resumed=await repository.claim("restarted-worker");assert.ok(resumed);assert.equal(resumed.id,active.id);
  assert.ok(BigInt(resumed.lease.fence)>BigInt(oldLease.fence));
  await assert.rejects(repository.heartbeat(oldLease,0.2),/lease expired/);
  const revision=await repository.saveCandidate(resumed.lease,{snapshot:{tracks:[]},operations:[],media:[]});
  await assert.rejects(pool.query("UPDATE host_revisions SET snapshot='{}' WHERE id=$1",[revision.id]),/immutable/);
  const artifact=await repository.recordArtifact(resumed.lease,{revisionId:String(revision.id),profile:{format:"mp4"},localPath:"/private/test.mp4",sha256:"a".repeat(64),sizeBytes:"4294967297",validation:{valid:true}});
  const publishInput={artifactId:String(artifact.id),body:"Done",title:"Cut",durationSeconds:10,sourceVideoIds:["source-video"]};
  // A late source failure occurs after the cut insert; the entire publication must roll back.
  await assert.rejects(repository.publish(resumed.lease,{...publishInput,sourceVideoIds:["not-in-project"]}),/outside project/);
  assert.equal((await pool.query("SELECT count(*) AS count FROM videos WHERE kind='cut'")).rows[0].count,"0");
  assert.equal((await pool.query("SELECT head_revision_id FROM host_sequences WHERE id=$1",[sequence.id])).rows[0].head_revision_id,null);
  const publication=await repository.publish(resumed.lease,publishInput);
  assert.equal((await repository.publish(resumed.lease,publishInput)).video_id,publication.video_id);
  assert.equal((await pool.query("SELECT count(*) AS count FROM host_replies")).rows[0].count,"1");
  const reply=(await pool.query("SELECT c.* FROM comments c JOIN host_replies r ON r.comment_id=c.id WHERE r.request_id=$1",[first.id])).rows[0];
  assert.equal(reply.video_id,"source-video");assert.equal(reply.parent_id,"original-comment");assert.equal(reply.author_id,"kinema-agent");
  assert.equal((await pool.query("SELECT raw_id FROM video_links WHERE cut_id=$1",[publication.video_id])).rows[0].raw_id,"source-video");
  assert.equal((await pool.query("SELECT status FROM video_files WHERE video_id=$1",[publication.video_id])).rows[0].status,"ready");
  assert.equal((await pool.query("SELECT size_bytes FROM host_artifacts WHERE id=$1",[artifact.id])).rows[0].size_bytes,"4294967297");
  // The queued competing request retains its original target; it cannot silently overwrite the head.
  assert.equal(await repository.claim("next-worker"),null);
  assert.equal((await pool.query("SELECT state FROM host_requests WHERE idempotency_key='two'")).rows[0].state,"awaiting_clarification");
  const ask=await repository.submit({...base,action:"ask",idempotencyKey:"question",expectedRevisionId:String(revision.id)});
  const question=await repository.claim("question-worker");assert.ok(question);
  await assert.rejects(repository.saveCandidate(question.lease,{snapshot:{},operations:[],media:[]}),/cannot save/);
  await repository.finish(question.lease,"completed","An answer");
  assert.equal((await pool.query("SELECT head_revision_id FROM host_sequences WHERE id=$1",[sequence.id])).rows[0].head_revision_id,revision.id);
  const cancelling=await repository.submit({...base,idempotencyKey:"cancel",expectedRevisionId:String(revision.id)});
  const cancelled=await repository.claim("cancel-worker");assert.ok(cancelled);
  await repository.cancel(owner,String(cancelling.id));
  await assert.rejects(repository.heartbeat(cancelled.lease,0.5),/cancelled/);
  // Closing every connection simulates a host restart, without resetting persisted state.
  await pool.end();pool=createPool(url.toString());repository=new HostRepository(pool);
  assert.equal((await pool.query("SELECT state FROM host_requests WHERE id=$1",[ask.id])).rows[0].state,"completed");
  const events=await repository.events(owner,"project","0");assert.ok(events.length>0);
  assert.ok(events.every((event,index)=>index===0 || BigInt(String(event.id))>BigInt(String(events[index-1].id))));
  await transaction(pool,db=>appendEvent(db,"project","test.event",{}));
  const later=await repository.events(owner,"project",String(events.at(-1)!.id));assert.equal(later.length,1);
  const revocation=await repository.submit({...base,idempotencyKey:"revoke",expectedRevisionId:String(revision.id)});
  const revoked=await repository.claim("revoked-worker");assert.ok(revoked);
  await pool.query("UPDATE users SET removed_at=1 WHERE id=$1",[owner]);
  await assert.rejects(repository.authorizeTool(revoked.lease,true),/Access revoked/);
  await assert.rejects(repository.saveCandidate(revoked.lease,{snapshot:{},operations:[],media:[]}),/Access revoked/);
  assert.equal(revocation.state,"queued");
 } finally {
  await pool?.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();
 }
});
