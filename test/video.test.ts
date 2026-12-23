import assert from "node:assert/strict";
import { test } from "node:test";
import { DelayMeter, VideoRate } from "../video-rate.ts";

test("the viewer reports delay growth, not clock offsets", () => {
	const meter = new DelayMeter();
	meter.sample(29000, 300);
	meter.sample(29100, 560);
	meter.sample(29220, 600);
	assert.equal(meter.read(), 160);
	assert.equal(meter.read(), undefined);
	meter.sample(29400, 700);
	assert.equal(meter.read(), 0);
});
test("video backs off quickly and recovers after sustained clear feedback", () => {
	const rate = new VideoRate();
	const start = rate.bitrate;
	rate.feedback(180, 600);
	const low = rate.bitrate;
	assert.ok(low < start);
	rate.feedback(180, 750);
	assert.equal(rate.bitrate, low);
	rate.feedback(10, 1100);
	rate.feedback(40, 4800);
	rate.feedback(15, 5200);
	assert.equal(rate.bitrate, low);
	rate.feedback(10, 9200);
	assert.equal(rate.bitrate, start);
	for (let i = 10; i < 30; i++) rate.feedback(1000, i * 1000);
	assert.equal(rate.bitrate, 500000);
	for (let i = 30; i < 100; i++) rate.feedback(0, i * 1000);
	assert.equal(rate.bitrate, 6000000);
});
