/**
 * Hand-built multipart/form-data encoder for `requestUrl`, which accepts only string/ArrayBuffer
 * bodies. The payload is fully buffered before calling, so the encoding is lossless. No Obsidian
 * imports, so it can be unit tested.
 */
export async function encodeMultipartFormData(
	fields: Record<string, string>,
	file: { fieldName: string; filename: string; mimeType: string; blob: Blob },
): Promise<{ body: ArrayBuffer; contentType: string }> {
	const boundary = "----obsidian-llm-" + Math.random().toString(36).slice(2);
	const encoder = new TextEncoder();
	const parts: Uint8Array[] = [];
	for (const [name, value] of Object.entries(fields)) {
		parts.push(encoder.encode(
			`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
		));
	}
	// Servers route on filename and content type: keep both intact, but strip quotes that would break
	// the Content-Disposition header.
	const safeName = file.filename.replace(/"/g, "'");
	parts.push(encoder.encode(
		`--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${safeName}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`
	));
	parts.push(new Uint8Array(await file.blob.arrayBuffer()));
	parts.push(encoder.encode(`\r\n--${boundary}--\r\n`));

	const total = parts.reduce((n, p) => n + p.byteLength, 0);
	const body = new Uint8Array(total);
	let offset = 0;
	for (const p of parts) {
		body.set(p, offset);
		offset += p.byteLength;
	}
	return { body: body.buffer, contentType: `multipart/form-data; boundary=${boundary}` };
}
