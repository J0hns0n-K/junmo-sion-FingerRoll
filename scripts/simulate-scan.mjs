// AI-authored command-line fixture input. Does not access Pico or the sensor.
import { submitSyntheticScan } from '../src/synthetic-scan-client.mjs';

try {
    const args = process.argv.slice(2);
    if (args.length < 1 || args.length > 2) throw new Error('사용법: node scripts/simulate-scan.mjs S001 [데모 주소]');
    const reply = await submitSyntheticScan({ studentId: args[0], origin: args[1] ?? 'http://127.0.0.1:4318' });
    console.log(JSON.stringify({ syntheticOnly: true, studentId: args[0], created: reply.result.created,
        firstRecognizedAt: reply.result.record.firstRecognizedAt, status: reply.result.record.status,
        recordedCount: reply.summary.counts.recorded }));
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
