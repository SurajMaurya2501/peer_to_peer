export type SignalingStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export type PeerConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed';

/** 'direct' = WebRTC DataChannel, 'relay' = file data forwarded through the signaling server */
export type TransportMode = 'direct' | 'relay';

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

/** Receiver -> sender flow-control acknowledgement (relay mode only) */
export interface FileAckMessage {
  type: 'file-ack';
  id: string;
  received: number;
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

export interface RelayHelloMessage {
  type: 'relay-hello';
}

export type DataChannelControlMessage =
  | FileMetaMessage
  | FileMetaAckMessage
  | FileAckMessage
  | FileCompleteMessage
  | FileCancelMessage;

export type RelayControlMessage = DataChannelControlMessage | RelayHelloMessage;

export interface NotificationBanner {
  id: string;
  level: 'info' | 'warning' | 'error' | 'success';
  message: string;
}
