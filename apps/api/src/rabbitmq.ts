import { declareQueues, publishJob, QUEUES, type JobMessage } from "@jobs/shared";
import { connect, type ChannelModel, type ConfirmChannel } from "amqplib";

export interface JobPublisher {
  publish(message: JobMessage): Promise<void>;
  close(): Promise<void>;
}

export function createRabbitPublisher(url: string | undefined): JobPublisher {
  let connection: ChannelModel | undefined;
  let channel: ConfirmChannel | undefined;
  let connectionPromise: Promise<ChannelModel> | undefined;
  let channelPromise: Promise<ConfirmChannel> | undefined;
  let channelFailure: Error | undefined;

  const getChannel = (): Promise<ConfirmChannel> => {
    if (channelFailure) {
      return Promise.reject(channelFailure);
    }
    if (channelPromise) {
      return channelPromise;
    }
    if (channel) {
      return Promise.resolve(channel);
    }
    channelPromise = (async () => {
      if (!url) {
        throw new Error("RabbitMQ URL is required");
      }
      if (!connectionPromise) {
        connectionPromise = connect(url);
      }
      connection = await connectionPromise;
      const confirmChannel = await connection.createConfirmChannel();
      channel = confirmChannel;
      confirmChannel.on("error", (error) => {
        console.error("RabbitMQ publishing channel error", error);
        channelFailure ??= error;
        channel = undefined;
      });
      confirmChannel.on("close", () => {
        channelFailure ??= new Error("RabbitMQ publishing channel closed");
        channel = undefined;
      });
      await declareQueues(confirmChannel);
      if (channelFailure) {
        throw new Error("RabbitMQ publishing channel failed", { cause: channelFailure });
      }
      return confirmChannel;
    })();
    return channelPromise;
  };

  return {
    async publish(message: JobMessage): Promise<void> {
      const confirmChannel = await getChannel();
      await publishJob(confirmChannel, QUEUES.JOBS, message);
    },
    async close(): Promise<void> {
      if (channel) {
        await channel.close();
      }
      if (connection) {
        await connection.close();
      } else if (connectionPromise) {
        const establishedConnection = await connectionPromise.catch(() => undefined);
        await establishedConnection?.close();
      }
    },
  };
}
