// v2.19 红线 4：带鉴权的图片加载组件。
// 原 <img src="/uploads/..."> 是匿名静态直链，已关闭；这里先 fetch Blob（带 Bearer），
// 再用 object URL 渲染，卸载时 revoke，避免 JWT 出现在 URL 里。
import React, { useEffect, useState } from 'react';
import { fetchUploadBlob } from '../api';

interface Props {
  storedName: string;
  alt?: string;
  className?: string;
  onClick?: () => void;
}

const AuthImage: React.FC<Props> = ({ storedName, alt, className, onClick }) => {
  const [url, setUrl] = useState('');

  useEffect(() => {
    let cancelled = false;
    let objectUrl = '';
    setUrl('');
    fetchUploadBlob(storedName)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => { if (!cancelled) setUrl(''); });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [storedName]);

  if (!url) return <div className={className} aria-label={alt || '附件加载中'} />;
  return <img src={url} alt={alt || ''} className={className} onClick={onClick} />;
};

export default AuthImage;
