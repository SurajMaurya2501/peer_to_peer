export type SignalingStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export type SignalingMode = 'cloud' | 'local';

export type PeerConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed';

export type TransferDirection = 'sending' | 'receiving';

export type TransferStatus =
  | 'queued'
  | 'transferring'
  | 'completed'
  | 'cancelled'
  | 'interrupted'
  | 'error';

export interface FileTransferItem {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  direction: TransferDirection;
  status: TransferStatus;
  transferredBytes: number;
  progress: number; // 0 to 100
  speedBytesPerSec: number;
  startedAt: number;
  completedAt?: number;
  downloadUrl?: string;
  errorMessage?: string;
}

export interface FileMetaMessage {
  type: 'file-meta';
  id: string;
  name: string;
  size: number;
  mimeType: string;
  totalChunks: number;
}

export interface FileMetaAckMessage {
  type: 'file-meta-ack';
  id: string;
}

export interface FileCompleteMessage {
  type: 'file-complete';
  id: string;
}

export interface FileCancelMessage {
  type: 'file-cancel';
  id: string;
  reason?: string;
}

export type DataChannelControlMessage =
  | FileMetaMessage
  | FileMetaAckMessage
  | FileCompleteMessage
  | FileCancelMessage;

export interface NotificationBanner {
  id: string;
  level: 'info' | 'warning' | 'error' | 'success';
  message: string;
}
