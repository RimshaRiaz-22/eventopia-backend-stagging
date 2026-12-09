FROM node:20
WORKDIR /src
COPY package*.json ./
RUN npm i --force
COPY . .
EXPOSE 4000
CMD ["npm", "run", "dev"]
