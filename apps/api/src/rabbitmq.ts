import {
  declareQueues,
  failPendingPublishes,
  publishJob,
  QUEUES,
  type JobMessage,
} from "@jobs/shared";
import { connect, type ChannelModel, type ConfirmChannel } from "amqplib";

export interface JobPublisher {
  publish(message: JobMessage): Promise<void>;
  close(): Promise<void>;
}

export function createRabbitPublisher(url: string | undefined): JobPublisher {
  let connection: ChannelModel | undefined;
  let channel: ConfirmChannel | undefined;
  let channelConnection: ChannelModel | undefined;
  let connectionPromise: Promise<ChannelModel> | undefined;
  let channelPromise: Promise<ConfirmChannel> | undefined;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  const channelClosePromises = new WeakMap<ConfirmChannel, Promise<void>>();

  const closeChannel = (channelToClose: ConfirmChannel): Promise<void> => {
    let closing = channelClosePromises.get(channelToClose);
    if (!closing) {
      closing = Promise.resolve().then(() => channelToClose.close());
      channelClosePromises.set(channelToClose, closing);
    }
    return closing;
  };

  const invalidateChannel = (failedChannel: ConfirmChannel): void => {
    if (channel !== failedChannel) {
      return;
    }

    channel = undefined;
    channelConnection = undefined;
    channelPromise = undefined;
  };

  const getConnection = (connectionUrl: string): Promise<ChannelModel> => {
    if (connection) {
      return Promise.resolve(connection);
    }

    const attempt = connect(connectionUrl).then(
      (establishedConnection) => {
        connection = establishedConnection;
        const onError = (error: Error) => {
          if (connection !== establishedConnection) {
            return;
          }
          console.error("RabbitMQ connection error", error);
          connection = undefined;
          connectionPromise = undefined;
          if (channelConnection === establishedConnection && channel) {
            failPendingPublishes(channel, error);
            invalidateChannel(channel);
          }
        };
        const onClose = () => {
          if (connection !== establishedConnection) {
            return;
          }
          connection = undefined;
          connectionPromise = undefined;
          if (channelConnection === establishedConnection && channel) {
            failPendingPublishes(channel, new Error("RabbitMQ publishing channel closed"));
            invalidateChannel(channel);
          }
        };
        establishedConnection.on("error", onError);
        establishedConnection.on("close", onClose);
        if (connectionPromise === attempt) {
          connectionPromise = undefined;
        }
        return establishedConnection;
      },
      (error: unknown) => {
        if (connectionPromise === attempt) {
          connectionPromise = undefined;
        }
        throw error;
      },
    );
    connectionPromise = attempt;
    return attempt;
  };

  const getChannel = (): Promise<ConfirmChannel> => {
    if (closed) {
      return Promise.reject(new Error("RabbitMQ publisher is closed"));
    }
    if (channel) {
      return Promise.resolve(channel);
    }
    if (channelPromise) {
      return channelPromise;
    }

    let initializingChannel: ConfirmChannel | undefined;
    const attempt = (async () => {
      if (!url) {
        throw new Error("RabbitMQ URL is required");
      }
      const activeConnection = await getConnection(url);
      if (closed) {
        throw new Error("RabbitMQ publisher is closed");
      }
      const confirmChannel = await activeConnection.createConfirmChannel();
      if (closed || connection !== activeConnection) {
        await closeChannel(confirmChannel).catch(() => undefined);
        if (closed) {
          throw new Error("RabbitMQ publisher is closed");
        }
        throw new Error("RabbitMQ connection closed during channel initialization");
      }

      initializingChannel = confirmChannel;
      channel = confirmChannel;
      channelConnection = activeConnection;
      confirmChannel.on("error", (error) => {
        console.error("RabbitMQ publishing channel error", error);
        invalidateChannel(confirmChannel);
      });
      confirmChannel.on("close", () => {
        invalidateChannel(confirmChannel);
      });
      await declareQueues(confirmChannel);
      if (channel !== confirmChannel) {
        throw new Error("RabbitMQ publishing channel failed during initialization");
      }
      return confirmChannel;
    })().catch(async (error: unknown) => {
      if (channelPromise === attempt) {
        channelPromise = undefined;
      }
      if (initializingChannel) {
        invalidateChannel(initializingChannel);
        const closingChannel = closeChannel(initializingChannel);
        if (closed) {
          void closingChannel.catch(() => undefined);
        } else {
          await closingChannel.catch(() => undefined);
        }
      }
      throw error;
    });
    channelPromise = attempt;
    return attempt;
  };

  return {
    async publish(message: JobMessage): Promise<void> {
      const confirmChannel = await getChannel();
      if (closed) {
        throw new Error("RabbitMQ publisher is closed");
      }
      await publishJob(confirmChannel, QUEUES.JOBS, message);
    },
    close(): Promise<void> {
      if (closePromise) {
        return closePromise;
      }

      closed = true;
      const channelAtShutdown = channel;
      if (channelAtShutdown) {
        failPendingPublishes(channelAtShutdown, new Error("RabbitMQ publisher is closed"));
      }
      const closingChannelAtShutdown = channelAtShutdown
        ? closeChannel(channelAtShutdown)
        : undefined;

      closePromise = (async () => {
        const closeFailures: unknown[] = [];
        await Promise.all([
          channelPromise?.catch(() => undefined),
          connectionPromise?.catch(() => undefined),
          closingChannelAtShutdown?.then(
            () => undefined,
            (error: unknown) => {
              closeFailures.push(error);
            },
          ),
        ]);

        const activeConnection = connection;

        channel = undefined;
        channelConnection = undefined;
        channelPromise = undefined;
        connection = undefined;
        connectionPromise = undefined;

        if (activeConnection) {
          try {
            await activeConnection.close();
          } catch (error) {
            closeFailures.push(error);
          }
        }

        if (closeFailures.length === 1) {
          throw closeFailures[0];
        }
        if (closeFailures.length > 1) {
          throw new AggregateError(closeFailures, "Failed to close RabbitMQ publisher");
        }
      })();
      return closePromise;
    },
  };
}
