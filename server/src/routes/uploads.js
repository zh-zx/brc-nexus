import { get, all, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { getSettingInt } from '../db/settings.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.join(__dirname, '../../data/uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// v2.19 安全（P0）：上传扩展名白名单。此前按原文件名扩展名落盘 + /uploads/ 同源无鉴权静态服务，
// 传 .html/.svg 后直接访问即可在本站源内执行脚本（存储型 XSS，可窃取 JWT）。
// 名单覆盖业务实际附件类型（照片/申请材料/表格）；新增类型前先评估是否可内联执行脚本。
const ALLOWED_UPLOAD_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic',
  '.pdf', '.xlsx', '.xls', '.csv', '.docx', '.doc', '.pptx', '.ppt', '.txt', '.zip',
]);

// v2.19 红线 4：下载响应由扩展名派生 MIME（不信任上传时记录的 mime），仅图片/PDF 内联预览，其余强制下载
const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.heic': 'image/heic',
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.txt': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
};
const INLINE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic', '.pdf']);

export default async function uploadRoutes(fastify) {
  // 上传附件（文件存 data/uploads/，元数据存 upload_file 表）
  fastify.post('/api/uploads', { preHandler: [authMiddleware] }, async (request, reply) => {
    const data = await request.file();
    if (!data) return reply.status(400).send({ error: '请选择文件' });
    const { v4: uuidv4 } = await import('uuid');
    const id = uuidv4();
    const ext = path.extname(data.filename || '').toLowerCase();
    if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
      return reply.status(400).send({
        error: `不支持的文件类型（${ext || '无扩展名'}）`,
        allowed: [...ALLOWED_UPLOAD_EXTS],
      });
    }
    const storedName = id + ext;
    const buffer = await data.toBuffer();
    const maxMb = Math.max(1, getSettingInt('upload.max_mb', 30));
    if (buffer.length > maxMb * 1024 * 1024) return reply.status(400).send({ error: `文件过大（>${maxMb}MB）` });
    fs.writeFileSync(path.join(UPLOAD_DIR, storedName), buffer);
    const refTable = request.query.refTable || '';
    const refId = request.query.refId || '';
    run('INSERT INTO upload_file (id, original_name, stored_name, mime, size, uploaded_by, ref_table, ref_id) VALUES (?,?,?,?,?,?,?,?)',
      [id, data.filename, storedName, data.mimetype || '', buffer.length, request.user?.username || '', refTable, refId]);
    return { success: true, file: { id, originalName: data.filename, storedName, mime: data.mimetype, size: buffer.length, refTable, refId, uploadedBy: request.user?.username || '' } };
  });

  fastify.get('/api/uploads', { preHandler: [authMiddleware] }, async (request, reply) => {
    const { refTable, refId } = request.query;
    let rows;
    if (refTable) {
      rows = all('SELECT * FROM upload_file WHERE ref_table = ? AND ref_id = ? ORDER BY created_at DESC', [refTable, refId]);
    } else {
      rows = all('SELECT * FROM upload_file ORDER BY created_at DESC LIMIT 200');
    }
    return {
      files: rows.map(r => ({
        id: r.id,
        originalName: r.original_name,
        storedName: r.stored_name,
        mime: r.mime,
        size: r.size,
        uploadedBy: r.uploaded_by,
        refTable: r.ref_table,
        refId: r.ref_id,
        createdAt: r.created_at,
      })),
    };
  });

  // 附件下载（v2.19 红线 4）：取代原 /uploads/ 匿名静态托管，一律鉴权 + nosniff。
  // 只认 upload_file.stored_name（服务端生成），不拼接用户输入，杜绝路径穿越。
  fastify.get('/api/uploads/file/:storedName', { preHandler: [authMiddleware] }, async (request, reply) => {
    const storedName = String(request.params.storedName || '');
    const row = get('SELECT * FROM upload_file WHERE stored_name = ?', [storedName]);
    if (!row) return reply.status(404).send({ error: '未找到文件' });
    const root = path.resolve(UPLOAD_DIR);
    const full = path.resolve(root, row.stored_name);
    if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) {
      return reply.status(404).send({ error: '文件不存在或已被清理' });
    }
    const ext = path.extname(row.stored_name).toLowerCase();
    const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
    const inline = INLINE_EXTS.has(ext);
    const filename = encodeURIComponent(row.original_name || row.stored_name);
    reply.header('Content-Type', mime);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${filename}`);
    return reply.send(fs.createReadStream(full));
  });

  fastify.delete('/api/uploads/:id', { preHandler: [authMiddleware] }, async (request, reply) => {
    const row = get('SELECT * FROM upload_file WHERE id = ?', [request.params.id]);
    if (!row) return reply.status(404).send({ error: '未找到文件' });
    if (request.user.role !== 'admin' && row.uploaded_by !== request.user.username) {
      return reply.status(403).send({ error: '无权删除该文件' });
    }
    try { fs.unlinkSync(path.join(UPLOAD_DIR, row.stored_name)); } catch (e) { /* ignore */ }
    run('DELETE FROM upload_file WHERE id = ?', [request.params.id]);
    return { success: true };
  });
}
